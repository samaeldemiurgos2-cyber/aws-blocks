// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ensureApiGatewayAccount } from './apigateway-account.js';

type EnsureApiGatewayAccount = (stack: cdk.Stack) => unknown;

/**
 * `@aws-cdk-blocks/hosting`'s own copy of `ensureApiGatewayAccount` (hosting does
 * not depend on core). It is not on hosting's export map, so it is loaded from
 * the module beside the `./constructs` entry that core already depends on.
 */
async function hostingEnsureApiGatewayAccount(): Promise<EnsureApiGatewayAccount> {
	const constructsEntry = import.meta.resolve('@aws-cdk-blocks/hosting/constructs');
	const mod = (await import(new URL('./server_origin.js', constructsEntry).href)) as {
		ensureApiGatewayAccount: EnsureApiGatewayAccount;
	};
	return mod.ensureApiGatewayAccount;
}

/** The rendered properties of each resource type the helper creates, keyed by type. */
function accountResources(ensure: EnsureApiGatewayAccount, env?: cdk.Environment): Record<string, unknown> {
	const stack = new cdk.Stack(new cdk.App(), 'ParityStack', { env });
	ensure(stack);
	const resources = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string }>;
	return Object.fromEntries(Object.entries(resources).map(([logicalId, r]) => [`${r.Type} ${logicalId}`, r]));
}

describe('ensureApiGatewayAccount', () => {
	// API Gateway does not send aws:SourceAccount/aws:SourceArn when it
	// delivers logs with this role, so the trust carries no condition.
	test('the CloudWatch role trusts API Gateway without a condition', () => {
		const stack = new cdk.Stack(new cdk.App(), 'ApiGatewayAccountStack');
		ensureApiGatewayAccount(stack);
		Template.fromStack(stack).hasResourceProperties('AWS::IAM::Role', {
			AssumeRolePolicyDocument: {
				Statement: [
					{
						Effect: 'Allow',
						Action: 'sts:AssumeRole',
						Principal: { Service: 'apigateway.amazonaws.com' },
						Condition: Match.absent(),
					},
				],
			},
		});
	});

	// The account setting is one per account and region, and deleting the
	// `AWS::ApiGateway::Account` resource does not reset it. If the role were
	// deleted with the stack, the setting would name a deleted role and every
	// other API in the region would stop logging. Both are retained so the
	// setting always names a role that exists.
	test('the role and the account setting outlive the stack', () => {
		const stack = new cdk.Stack(new cdk.App(), 'ApiGatewayAccountStack');
		ensureApiGatewayAccount(stack);
		const template = Template.fromStack(stack);
		for (const type of ['AWS::IAM::Role', 'AWS::ApiGateway::Account']) {
			template.resourceCountIs(type, 1);
			template.hasResource(type, { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
		}
	});

	test('keeps the logical ids existing stacks deployed with', () => {
		const stack = new cdk.Stack(new cdk.App(), 'ApiGatewayAccountStack');
		ensureApiGatewayAccount(stack);
		const resources = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string }>;
		const ids = Object.entries(resources).map(([id, r]) => `${r.Type} ${id}`);
		assert.ok(
			ids.some((id) => /^AWS::IAM::Role BlocksApiGatewayCloudWatchRole[0-9A-F]{8}$/.test(id)),
			ids.join(', '),
		);
		assert.ok(ids.includes('AWS::ApiGateway::Account BlocksApiGatewayAccount'), ids.join(', '));
	});

	// The two copies create the same role under the same id and share one
	// `Symbol.for` registry key, so whichever runs first on a stack decides the
	// role's trust. They must stay identical.
	for (const [label, env] of [
		['an environment-agnostic stack', undefined],
		['a stack with an explicit account and region', { account: '123456789012', region: 'eu-west-1' }],
	] as const) {
		test(`matches @aws-cdk-blocks/hosting's copy on ${label}`, async () => {
			const hostingEnsure = await hostingEnsureApiGatewayAccount();
			const core = accountResources(ensureApiGatewayAccount, env);
			assert.ok(
				Object.keys(core).some((key) => key.startsWith('AWS::IAM::Role ')),
				'core creates the role',
			);
			assert.deepStrictEqual(accountResources(hostingEnsure, env), core);
		});
	}
});
