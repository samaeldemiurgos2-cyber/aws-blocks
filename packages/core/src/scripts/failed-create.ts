// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { CloudFormationClient, StackEvent } from '@aws-sdk/client-cloudformation';
import { deploymentClientCredentials, resolveDeploymentTarget } from './deployment-target.js';
import { log } from './log.js';
import type { AssemblyStack } from './sandbox.js';

/** A resource that the failed first deploy of a stack left in the account, in no stack. */
export interface LeftoverResource {
	/** The CloudFormation resource type, for example `AWS::RDS::DBCluster`. */
	resourceType: string;
	logicalId: string;
	/** The name the next deploy collides with. Empty when CloudFormation did not report one. */
	physicalId: string;
}

/** What the failed create of a stack left in the way of the next deploy (see {@link failedCreateLeftovers}). */
export interface FailedCreateLeftovers {
	/** Created by the failed deploy and kept by its rollback, because their `DeletionPolicy` is `Retain`. */
	kept: LeftoverResource[];
	/** Not created, because a resource of that name exists already, in no stack. */
	existing: LeftoverResource[];
}

/**
 * The API Gateway CloudWatch Logs role and the account setting that names it
 * (`ensureApiGatewayAccount()`). They are retained so that the region's
 * setting never names a deleted role (D-034 in `docs/DECISIONS.md`), so a
 * rollback keeps them too. They are not leftovers: neither takes a fixed name,
 * so the next deploy does not collide with them, and deleting the role while
 * the region's `aws apigateway get-account` names it stops access logging for
 * every API in the region.
 */
function isApiGatewayAccountSetting({ resourceType, logicalId }: LeftoverResource): boolean {
	return (
		(resourceType === 'AWS::ApiGateway::Account' && logicalId === 'BlocksApiGatewayAccount') ||
		(resourceType === 'AWS::IAM::Role' && /^BlocksApiGatewayCloudWatchRole[0-9A-F]{8}$/.test(logicalId))
	);
}

/** The reason of a `CREATE_FAILED` event when the name is taken. Resource handlers end it with `HandlerErrorCode: AlreadyExists`. */
const ALREADY_EXISTS = /\balready exists\b|\bAlreadyExists\b/i;

/** The name in that reason, as the resource handlers word it. */
const EXISTING_IDENTIFIER = /with identifier '([^']+)' already exists/;

/**
 * The resources that the failed create of a stack left behind, from all of the
 * stack's `events`. A stack whose create failed has had that one operation, so
 * every event belongs to it.
 *
 * CloudFormation does not delete a resource with `DeletionPolicy: Retain` when
 * it rolls a create back: the resource gets a `DELETE_SKIPPED` event and stays
 * in the account. `BlocksPresets.production` gives that policy to the
 * resources that hold data, so that a destroy keeps the data. A rollback keeps
 * them too, and each one with a fixed name (an Aurora cluster, a DynamoDB
 * table, a `FileBucket` bucket) makes the next create fail with "Resource of
 * type … with identifier … already exists".
 *
 * - `kept`: a `DELETE_SKIPPED` event with a physical id. Without one, the
 *   create was cancelled before the resource existed.
 * - `existing`: a `CREATE_FAILED` event whose reason is that the resource
 *   already exists. The rollback writes `DELETE_SKIPPED` for it too, so it is
 *   never also `kept`. The event says that the name is taken, not whose the
 *   resource is: it can be the leftover of an earlier failed deploy, a
 *   resource a destroyed production stack kept with its data, or a resource
 *   of something else.
 *
 * The API Gateway CloudWatch Logs role and its account setting are never
 * `kept` (see {@link isApiGatewayAccountSetting}).
 */
export function failedCreateLeftovers(events: readonly StackEvent[]): FailedCreateLeftovers {
	const kept = new Map<string, LeftoverResource>();
	const existing = new Map<string, LeftoverResource>();
	for (const event of events) {
		const { LogicalResourceId: logicalId, ResourceType: resourceType } = event;
		// A stack is never a leftover: the stack's own events, and a nested stack, which keeps its own resources.
		if (!logicalId || !resourceType || resourceType === 'AWS::CloudFormation::Stack') continue;
		const reason = event.ResourceStatusReason ?? '';
		if (event.ResourceStatus === 'CREATE_FAILED' && ALREADY_EXISTS.test(reason)) {
			const physicalId = EXISTING_IDENTIFIER.exec(reason)?.[1] ?? event.PhysicalResourceId ?? '';
			existing.set(logicalId, { resourceType, logicalId, physicalId });
		} else if (event.ResourceStatus === 'DELETE_SKIPPED' && event.PhysicalResourceId) {
			kept.set(logicalId, { resourceType, logicalId, physicalId: event.PhysicalResourceId });
		}
	}
	return {
		kept: [...kept.values()].filter(
			(resource) => !existing.has(resource.logicalId) && !isApiGatewayAccountSetting(resource),
		),
		existing: [...existing.values()],
	};
}

/** The status of a stack whose create failed: its only next operation is a delete. */
const FAILED_CREATE_STATUS = /^ROLLBACK_(?:COMPLETE|FAILED)$/;

/** How many pages (100 events each) of a failed create are read: a create and its rollback write about five events per resource. */
const MAX_EVENT_PAGES = 50;

/**
 * The leftovers of the stack `stackName` (see {@link failedCreateLeftovers})
 * when its create failed and rolled back. `undefined` when the stack does not
 * exist or is in any other state, and when it has more events than
 * {@link MAX_EVENT_PAGES} pages: from a part of them, a resource that existed
 * before the deploy could pass for one the deploy created. Rejects when
 * CloudFormation can't be read.
 */
export async function readFailedCreateLeftovers(
	cfn: CloudFormationClient,
	stackName: string,
): Promise<FailedCreateLeftovers | undefined> {
	// Loaded only when a failed deploy is examined, like the other SDK clients of the scripts: no deploy that succeeds pays for it.
	const { DescribeStacksCommand, DescribeStackEventsCommand } = await import('@aws-sdk/client-cloudformation');
	let stack: { StackId?: string; StackStatus?: string } | undefined;
	try {
		stack = (await cfn.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0];
	} catch (error) {
		if (/does not exist/i.test(error instanceof Error ? error.message : '')) return undefined;
		throw error;
	}
	if (!stack?.StackStatus || !FAILED_CREATE_STATUS.test(stack.StackStatus)) return undefined;
	const events: StackEvent[] = [];
	let nextToken: string | undefined;
	for (let page = 0; page < MAX_EVENT_PAGES; page++) {
		// By id: the events of this stack, not of one that takes its name meanwhile.
		const result = await cfn.send(
			new DescribeStackEventsCommand({ StackName: stack.StackId ?? stackName, NextToken: nextToken }),
		);
		events.push(...(result.StackEvents ?? []));
		nextToken = result.NextToken;
		if (!nextToken) return failedCreateLeftovers(events);
	}
	return undefined;
}

/** A physical id that a printed command can carry as it is: no shell syntax, no terminal control sequence. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * The AWS CLI command that shows `resource` (when it was created, its tags,
 * its deletion protection), for the resource types the Building Blocks keep
 * under `BlocksPresets.production`. It only reads. `undefined` for another
 * type, and for a physical id that is not a plain name.
 *
 * No command that deletes is ever printed: the stack events show that a
 * resource of that name is in the account, not that nothing needs it. A
 * `Database` runs its migrations during the deploy, and a name that was taken
 * can belong to a resource that holds a destroyed stack's data.
 */
function inspectCommand(
	{ resourceType, physicalId }: LeftoverResource,
	region: string | undefined,
): string | undefined {
	if (!PLAIN_ID.test(physicalId)) return undefined;
	const at = region && PLAIN_ID.test(region) ? ` --region ${region}` : '';
	switch (resourceType) {
		case 'AWS::RDS::DBCluster':
			return `aws rds describe-db-clusters${at} --db-cluster-identifier ${physicalId}`;
		case 'AWS::DSQL::Cluster':
			return `aws dsql get-cluster${at} --identifier ${physicalId}`;
		case 'AWS::DynamoDB::Table':
		case 'AWS::DynamoDB::GlobalTable':
			return `aws dynamodb describe-table${at} --table-name ${physicalId}`;
		case 'AWS::S3::Bucket':
			return `aws s3api get-bucket-tagging${at} --bucket ${physicalId}`;
		default:
			return undefined;
	}
}

/** `resources` as indented lines, type then name, and the commands that show them. */
function listed(
	resources: readonly LeftoverResource[],
	region: string | undefined,
): { total: string; names: string[]; inspect: string[] } {
	const width = Math.max(...resources.map((resource) => resource.resourceType.length));
	return {
		total: `${resources.length} resource${resources.length === 1 ? '' : 's'}`,
		names: resources.map(
			({ resourceType, logicalId, physicalId }) =>
				`     ${resourceType.padEnd(width)}  ${PLAIN_ID.test(physicalId) ? physicalId : `(logical id ${logicalId})`}`,
		),
		inspect: resources.flatMap((resource) => {
			const command = inspectCommand(resource, region);
			return command ? [`     ${command}`] : [];
		}),
	};
}

/**
 * What a failed deploy prints about `leftovers` of `stack`: which resources
 * are in the way of the next deploy, why, and what to check before removing
 * one. It names each resource and gives a command that shows it, never one
 * that deletes it (see {@link inspectCommand}). `undefined` when there are
 * none. `invocation` is how the user runs the deploy. Kept pure so it can be
 * asserted in a unit test.
 */
export function failedCreateNote(
	stack: AssemblyStack,
	leftovers: FailedCreateLeftovers,
	invocation = 'npm run deploy',
): string | undefined {
	const lines: string[] = [];
	const beforeDeleting = [
		'   Delete one only when you are sure that it is the one a failed deploy of this app left, and that nothing',
		'   needs what it holds: a Database runs its migrations during the deploy. If in doubt, back it up first',
		'   (for an Aurora cluster, a snapshot). Where it has deletion protection, turn that off before you delete it,',
		`   in the console of its service or with the AWS CLI. \`${invocation}\` deletes nothing itself.`,
	];
	if (leftovers.kept.length > 0) {
		const { total, names, inspect } = listed(leftovers.kept, stack.region);
		lines.push(
			'',
			`⚠️  The rollback of ${stack.stackName} did not delete ${total} that this deploy had started to create,`,
			'   because the removal policy is RETAIN (CloudFormation reports DELETE_SKIPPED):',
			...names,
			`   The next \`${invocation}\` creates the stack again, and fails with "already exists" on each of them`,
			'   whose name the app fixes, such as a database cluster, a table or a FileBucket bucket.',
			...(inspect.length > 0
				? [
						'   Before you deploy again, look at each one, for example when it was created or which stack its tags name:',
						...inspect,
					]
				: []),
			...beforeDeleting,
		);
	}
	if (leftovers.existing.length > 0) {
		const { total, names, inspect } = listed(leftovers.existing, stack.region);
		lines.push(
			'',
			`⚠️  ${stack.stackName} was not created: the name of ${total} that it defines is taken:`,
			...names,
			'   CloudFormation reports that the name exists, not what the resource belongs to. It can be left from an',
			'   earlier deploy of this app that failed and rolled back, kept with its data when a production stack was',
			'   destroyed (removal policy RETAIN), or part of something else.',
			`   Every \`${invocation}\` fails on it while the name is taken.`,
			...(inspect.length > 0
				? [
						'   Look at it before you change anything, for example when it was created or which stack its tags name:',
						...inspect,
					]
				: []),
			...beforeDeleting,
		);
	}
	return lines.length > 0 ? lines.join('\n') : undefined;
}

/** CloudFormation clients for {@link reportFailedCreateLeftovers}. */
export interface FailedCreateClients {
	/** The client for a Region (`undefined`: the Region CDK deploys to). */
	cfnFor: (region: string | undefined) => CloudFormationClient;
	/** The Region CDK deploys to, for a stack that names none. */
	region?: string;
	destroy: () => void;
}

/**
 * CloudFormation clients for the account and Region CDK deploys to. SDK v3
 * clients don't read `cdk.json` or `AWS_DEFAULT_PROFILE`, and with both access
 * keys and `AWS_PROFILE` in the environment they use the profile where CDK
 * uses the keys (see `resolveDeploymentTarget` and `deploymentClientCredentials`).
 */
export async function failedCreateClients(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<FailedCreateClients> {
	const target = await resolveDeploymentTarget({ projectRoot, env });
	// Loaded only when a failed deploy is examined (see readFailedCreateLeftovers).
	const { CloudFormationClient } = await import('@aws-sdk/client-cloudformation');
	const region = target.region ?? undefined;
	const credentials = deploymentClientCredentials(target, env);
	const byRegion = new Map<string | undefined, CloudFormationClient>();
	return {
		cfnFor: (stackRegion) => {
			const key = stackRegion ?? region;
			let cfn = byRegion.get(key);
			if (!cfn) {
				cfn = new CloudFormationClient({ region: key, ...credentials, maxAttempts: 2 });
				byRegion.set(key, cfn);
			}
			return cfn;
		},
		region,
		destroy: () => {
			for (const cfn of byRegion.values()) cfn.destroy();
		},
	};
}

export interface FailedCreateReportOptions {
	/** The stacks the failed deploy targeted, in the account its credentials were verified for. */
	stacks: readonly AssemblyStack[];
	/** Makes the clients; called only when there is a stack to read. */
	clients: () => Promise<FailedCreateClients>;
	/** How the user runs the deploy, in the guidance. Default: `npm run deploy`. */
	invocation?: string;
}

/**
 * After a deploy failed: for each of `stacks` whose first create failed and
 * rolled back, print which resources are left in the account and stop the
 * next deploy, and what to check before removing one (see
 * {@link failedCreateNote}). A stack in any other state prints nothing.
 *
 * Never throws: the caller is about to report why the deploy failed, and a
 * stack that can't be read (no permission, no Region) must not replace that.
 */
export async function reportFailedCreateLeftovers(options: FailedCreateReportOptions): Promise<void> {
	if (options.stacks.length === 0) return;
	try {
		const clients = await options.clients();
		try {
			for (const stack of options.stacks) {
				try {
					const leftovers = await readFailedCreateLeftovers(clients.cfnFor(stack.region), stack.stackName);
					const note =
						leftovers &&
						failedCreateNote(
							{ ...stack, region: stack.region ?? clients.region },
							leftovers,
							options.invocation,
						);
					// Part of the failure's verdict, like the banner before it: not hidden at any log level.
					if (note) console.log(note);
				} catch (error) {
					log.debugError(error);
				}
			}
		} finally {
			clients.destroy();
		}
	} catch (error) {
		log.debugError(error);
	}
}
