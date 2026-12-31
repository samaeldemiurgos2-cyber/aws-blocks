// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { CloudFormationClient, StackEvent } from '@aws-sdk/client-cloudformation';
import {
	type FailedCreateClients,
	failedCreateLeftovers,
	failedCreateNote,
	readFailedCreateLeftovers,
	reportFailedCreateLeftovers,
} from './failed-create.js';

const STACK_ID = 'arn:aws:cloudformation:us-east-1:111122223333:stack/shop-prod/0a1b2c3d';
const CLUSTER = 'shop-prod-shop-main';
const LOG_BUCKET = 'shop-prod-configlogdeliveryblocksc-ih4msjk9mhcf';

const event = (
	LogicalResourceId: string,
	ResourceType: string,
	ResourceStatus: string,
	PhysicalResourceId = '',
	ResourceStatusReason?: string,
): StackEvent =>
	({
		StackId: STACK_ID,
		StackName: 'shop-prod',
		LogicalResourceId,
		ResourceType,
		ResourceStatus,
		PhysicalResourceId,
		ResourceStatusReason,
	}) as StackEvent;

const ownEvent = (status: string): StackEvent => event('shop-prod', 'AWS::CloudFormation::Stack', status, STACK_ID);

// A first deploy, newest event first, as CloudFormation returns them: CloudFront refuses a function
// while the Aurora cluster is still being created, and the rollback skips what the stack retains.
const FIRST_DEPLOY: StackEvent[] = [
	ownEvent('ROLLBACK_COMPLETE'),
	event('RouteStore', 'AWS::CloudFront::KeyValueStore', 'DELETE_COMPLETE', 'kvs-1'),
	event('BlocksConfigLogsBucket', 'AWS::S3::Bucket', 'DELETE_SKIPPED', LOG_BUCKET),
	// Its create was cancelled before the log group existed: there is nothing to keep.
	event('MigrationLogs', 'AWS::Logs::LogGroup', 'DELETE_SKIPPED'),
	event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'DELETE_SKIPPED', CLUSTER),
	ownEvent('ROLLBACK_IN_PROGRESS'),
	event('MigrationLogs', 'AWS::Logs::LogGroup', 'CREATE_FAILED', '', 'Resource creation cancelled'),
	event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'CREATE_FAILED', CLUSTER, 'Resource creation cancelled'),
	event(
		'KvsRouterResponse',
		'AWS::CloudFront::Function',
		'CREATE_FAILED',
		'',
		`Resource handler returned message: "Limit exceeded for resource of type 'AWS::CloudFront::Function'. Reason: Rate exceeded" (HandlerErrorCode: ServiceLimitExceeded)`,
	),
	event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'CREATE_IN_PROGRESS', CLUSTER, 'Resource creation Initiated'),
	event('BlocksConfigLogsBucket', 'AWS::S3::Bucket', 'CREATE_COMPLETE', LOG_BUCKET),
	ownEvent('CREATE_IN_PROGRESS'),
];

// The deploy after it: the cluster of the first deploy is still there, so this create fails on its name.
const RETRY: StackEvent[] = [
	ownEvent('ROLLBACK_COMPLETE'),
	event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'DELETE_SKIPPED', CLUSTER),
	ownEvent('ROLLBACK_IN_PROGRESS'),
	event(
		'mainAuroraCluster',
		'AWS::RDS::DBCluster',
		'CREATE_FAILED',
		'',
		`Resource handler returned message: "Resource of type 'AWS::RDS::DBCluster' with identifier '${CLUSTER}' already exists." (RequestToken: bd67ef7e, HandlerErrorCode: AlreadyExists)`,
	),
	event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'CREATE_IN_PROGRESS'),
	ownEvent('CREATE_IN_PROGRESS'),
];

const cluster = { resourceType: 'AWS::RDS::DBCluster', logicalId: 'mainAuroraCluster', physicalId: CLUSTER };
const logBucket = { resourceType: 'AWS::S3::Bucket', logicalId: 'BlocksConfigLogsBucket', physicalId: LOG_BUCKET };

describe('failedCreateLeftovers', () => {
	it('names the resources the rollback skipped that exist, and none that was deleted or never created', () => {
		assert.deepStrictEqual(failedCreateLeftovers(FIRST_DEPLOY), { kept: [logBucket, cluster], existing: [] });
	});

	it('reports a resource whose name was taken as existing, never as one this deploy created', () => {
		// The rollback writes DELETE_SKIPPED for it as well: its data may be that of a destroyed stack.
		assert.deepStrictEqual(failedCreateLeftovers(RETRY), { kept: [], existing: [cluster] });
	});

	// They are retained so that the region's API Gateway account setting never names a deleted role
	// (D-034). They take no fixed name, so the next deploy does not collide with them, and deleting the
	// role while the setting names it stops access logging for every API in the region.
	it('leaves out the API Gateway CloudWatch Logs role and account setting the rollback kept', () => {
		const role = 'shop-prod-BlocksApiGatewayCloudWatchRole1A2B3C4D-x9y8z7';
		const events = [
			ownEvent('ROLLBACK_COMPLETE'),
			event('BlocksApiGatewayAccount', 'AWS::ApiGateway::Account', 'DELETE_SKIPPED', 'shop-p-Blocks-abc123'),
			event('BlocksApiGatewayCloudWatchRole1A2B3C4D', 'AWS::IAM::Role', 'DELETE_SKIPPED', role),
			event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'DELETE_SKIPPED', CLUSTER),
			ownEvent('ROLLBACK_IN_PROGRESS'),
		];
		assert.deepStrictEqual(failedCreateLeftovers(events), { kept: [cluster], existing: [] });
	});

	it('still reports another retained role', () => {
		const events = [
			ownEvent('ROLLBACK_COMPLETE'),
			event('ReportsRole1A2B3C4D', 'AWS::IAM::Role', 'DELETE_SKIPPED', 'shop-prod-reports'),
		];
		assert.deepStrictEqual(failedCreateLeftovers(events), {
			kept: [{ resourceType: 'AWS::IAM::Role', logicalId: 'ReportsRole1A2B3C4D', physicalId: 'shop-prod-reports' }],
			existing: [],
		});
	});

	it('finds nothing in a rollback that deleted everything', () => {
		const deleted = [
			ownEvent('ROLLBACK_COMPLETE'),
			event('Table', 'AWS::DynamoDB::Table', 'DELETE_COMPLETE', 'shop-jdoe-shop-todos'),
			event('Fn', 'AWS::Lambda::Function', 'CREATE_FAILED', '', 'Rate exceeded'),
		];
		assert.deepStrictEqual(failedCreateLeftovers(deleted), { kept: [], existing: [] });
	});
});

describe('failedCreateNote', () => {
	const stack = { stackName: 'shop-prod', region: 'us-east-1' };
	const table = { resourceType: 'AWS::DynamoDB::Table', logicalId: 'Users', physicalId: 'shop-prod-shop-users' };
	const dsql = {
		resourceType: 'AWS::DSQL::Cluster',
		logicalId: 'DsqlCluster',
		physicalId: 'abcdefghijklmnopqrstuvwxyz',
	};
	/** An AWS CLI call that changes or removes a resource. The note may only print calls that read. */
	const WRITES = /\baws \S+ (?:delete|modify|update|remove|put|rb|rm)\b|--skip-final-snapshot|--force\b/;

	it('names each resource the rollback kept and how to look at it, and says why the next deploy fails', () => {
		const note = failedCreateNote(stack, { kept: [logBucket, cluster], existing: [] }) ?? '';
		assert.ok(note.includes(`AWS::RDS::DBCluster  ${CLUSTER}`), note);
		assert.ok(note.includes(`AWS::S3::Bucket      ${LOG_BUCKET}`), note);
		assert.ok(
			note.includes(`aws rds describe-db-clusters --region us-east-1 --db-cluster-identifier ${CLUSTER}`),
			note,
		);
		assert.ok(note.includes(`aws s3api get-bucket-tagging --region us-east-1 --bucket ${LOG_BUCKET}`), note);
		assert.ok(note.includes('already exists'), note);
	});

	it('does not say whose a resource with a taken name is, and names what it can be', () => {
		const note = failedCreateNote(stack, { kept: [], existing: [cluster] }, 'npx cdk-blocks deploy') ?? '';
		assert.ok(note.includes(`AWS::RDS::DBCluster  ${CLUSTER}`), note);
		assert.ok(
			note.includes(`aws rds describe-db-clusters --region us-east-1 --db-cluster-identifier ${CLUSTER}`),
			note,
		);
		// It can be the retained data of a destroyed stack: that is what RETAIN is for.
		assert.match(note, /kept with its data when a production stack was\s+destroyed/);
		assert.ok(note.includes('`npx cdk-blocks deploy`'), note);
	});

	it('never prints a command that changes or deletes a resource, and tells the user to back up first', () => {
		for (const leftovers of [
			{ kept: [cluster, logBucket, table, dsql], existing: [] },
			{ kept: [], existing: [cluster, logBucket, table, dsql] },
		]) {
			const note = failedCreateNote(stack, leftovers) ?? '';
			assert.doesNotMatch(note, WRITES);
			assert.ok(note.includes('back it up first'), note);
			assert.ok(note.includes('migrations'), note);
		}
	});

	it('gives the read command of a table and of an Aurora DSQL cluster, without a Region when the stack has none', () => {
		const note = failedCreateNote({ stackName: 'shop-prod' }, { kept: [table, dsql], existing: [] }) ?? '';
		assert.ok(note.includes('aws dynamodb describe-table --table-name shop-prod-shop-users'), note);
		assert.ok(note.includes('aws dsql get-cluster --identifier abcdefghijklmnopqrstuvwxyz'), note);
	});

	it('lists a resource it has no command for, and never puts an id that is not a plain name in a command', () => {
		const note =
			failedCreateNote(stack, {
				kept: [
					{ resourceType: 'AWS::Cognito::UserPool', logicalId: 'Pool', physicalId: 'us-east-1_AbCdEf' },
					{ resourceType: 'AWS::S3::Bucket', logicalId: 'Odd', physicalId: 'x; rm -rf ~' },
				],
				existing: [],
			}) ?? '';
		assert.ok(note.includes('AWS::Cognito::UserPool  us-east-1_AbCdEf'), note);
		assert.ok(note.includes('(logical id Odd)'), note);
		assert.ok(!note.includes('rm -rf') && !note.includes('aws '), note);
	});

	it('has nothing to say without leftovers', () => {
		assert.strictEqual(failedCreateNote(stack, { kept: [], existing: [] }), undefined);
	});
});

type Send = (command: {
	constructor: { name: string };
	input: { StackName?: string; NextToken?: string };
}) => Promise<unknown>;

/** A fake CloudFormation client for one stack: its status, and its events in `pages`. Records each call. */
function fakeCfn(status: string | Error, pages: StackEvent[][], calls: string[] = []): CloudFormationClient {
	const send: Send = async (command) => {
		calls.push(`${command.constructor.name} ${command.input.StackName} ${command.input.NextToken ?? '-'}`);
		if (command.constructor.name === 'DescribeStacksCommand') {
			if (status instanceof Error) throw status;
			return { Stacks: [{ StackId: STACK_ID, StackStatus: status }] };
		}
		const index = command.input.NextToken === undefined ? 0 : Number(command.input.NextToken);
		return { StackEvents: pages[index], NextToken: index + 1 < pages.length ? String(index + 1) : undefined };
	};
	return { send } as unknown as CloudFormationClient;
}

describe('readFailedCreateLeftovers', () => {
	it('reads every page of the events of a stack whose create rolled back, by stack id', async () => {
		const calls: string[] = [];
		const cfn = fakeCfn('ROLLBACK_COMPLETE', [FIRST_DEPLOY.slice(0, 4), FIRST_DEPLOY.slice(4)], calls);
		assert.deepStrictEqual(await readFailedCreateLeftovers(cfn, 'shop-prod'), {
			kept: [logBucket, cluster],
			existing: [],
		});
		assert.deepStrictEqual(calls, [
			'DescribeStacksCommand shop-prod -',
			`DescribeStackEventsCommand ${STACK_ID} -`,
			`DescribeStackEventsCommand ${STACK_ID} 1`,
		]);
	});

	it('reads a stack whose rollback failed too', async () => {
		assert.deepStrictEqual(await readFailedCreateLeftovers(fakeCfn('ROLLBACK_FAILED', [RETRY]), 'shop-prod'), {
			kept: [],
			existing: [cluster],
		});
	});

	for (const status of ['CREATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'ROLLBACK_IN_PROGRESS']) {
		it(`reads no event of a stack in ${status}: its DELETE_SKIPPED events are those of earlier deploys`, async () => {
			const calls: string[] = [];
			assert.strictEqual(
				await readFailedCreateLeftovers(fakeCfn(status, [FIRST_DEPLOY], calls), 'shop-prod'),
				undefined,
			);
			assert.deepStrictEqual(calls, ['DescribeStacksCommand shop-prod -']);
		});
	}

	it('has no answer for a stack that does not exist', async () => {
		const missing = new Error('Stack with id shop-prod does not exist');
		assert.strictEqual(await readFailedCreateLeftovers(fakeCfn(missing, []), 'shop-prod'), undefined);
	});

	it('has no answer when the events do not end: a part of them could show an existing resource as a new one', async () => {
		let reads = 0;
		const endless = {
			send: async (command: { constructor: { name: string } }) => {
				if (command.constructor.name === 'DescribeStacksCommand') {
					return { Stacks: [{ StackId: STACK_ID, StackStatus: 'ROLLBACK_COMPLETE' }] };
				}
				reads++;
				return {
					StackEvents: [event('mainAuroraCluster', 'AWS::RDS::DBCluster', 'DELETE_SKIPPED', CLUSTER)],
					NextToken: 'more',
				};
			},
		} as unknown as CloudFormationClient;
		assert.strictEqual(await readFailedCreateLeftovers(endless, 'shop-prod'), undefined);
		assert.ok(reads > 1);
	});

	it('rejects when CloudFormation refuses the read', async () => {
		const denied = Object.assign(new Error('not authorized to perform: cloudformation:DescribeStacks'), {
			name: 'AccessDenied',
		});
		await assert.rejects(readFailedCreateLeftovers(fakeCfn(denied, []), 'shop-prod'), /not authorized/);
	});
});

describe('reportFailedCreateLeftovers', () => {
	/** Clients over one fake per Region, and how often they were closed. */
	function clientsFor(byRegion: Record<string, CloudFormationClient>): FailedCreateClients & { closed: number } {
		const clients = {
			closed: 0,
			region: 'us-east-1',
			cfnFor: (region: string | undefined) => byRegion[region ?? 'us-east-1'],
			destroy: () => {
				clients.closed++;
			},
		};
		return clients;
	}

	it('prints the leftovers of the stack that rolled back, with the Region CDK deploys to, and of no other stack', async (t) => {
		const log = t.mock.method(console, 'log', () => {});
		const clients = clientsFor({
			'us-east-1': fakeCfn('ROLLBACK_COMPLETE', [FIRST_DEPLOY]),
			'eu-west-1': fakeCfn('UPDATE_ROLLBACK_COMPLETE', [FIRST_DEPLOY]),
		});
		await reportFailedCreateLeftovers({
			// The first stack names no Region: it is in the one CDK deploys to.
			stacks: [{ stackName: 'shop-prod' }, { stackName: 'other-prod', region: 'eu-west-1' }],
			clients: async () => clients,
		});
		assert.strictEqual(log.mock.callCount(), 1);
		const printed = String(log.mock.calls[0].arguments[0]);
		assert.ok(printed.includes(`AWS::RDS::DBCluster  ${CLUSTER}`), printed);
		assert.ok(
			printed.includes(`aws rds describe-db-clusters --region us-east-1 --db-cluster-identifier ${CLUSTER}`),
			printed,
		);
		assert.ok(!printed.includes('other-prod'), printed);
		assert.strictEqual(clients.closed, 1);
	});

	it('never throws, and prints nothing, when a stack cannot be read or no client can be made', async (t) => {
		const log = t.mock.method(console, 'log', () => {});
		const clients = clientsFor({ 'us-east-1': fakeCfn(new Error('ExpiredToken'), []) });
		await reportFailedCreateLeftovers({ stacks: [{ stackName: 'shop-prod' }], clients: async () => clients });
		assert.strictEqual(clients.closed, 1);
		await reportFailedCreateLeftovers({
			stacks: [{ stackName: 'shop-prod' }],
			clients: async () => {
				throw new Error('Region is missing');
			},
		});
		assert.strictEqual(log.mock.callCount(), 0);
	});

	it('makes no client without a stack to read', async () => {
		await reportFailedCreateLeftovers({
			stacks: [],
			clients: async () => assert.fail('no stack: no client'),
		});
	});
});
