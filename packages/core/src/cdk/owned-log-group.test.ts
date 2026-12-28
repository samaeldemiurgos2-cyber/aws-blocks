// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { keepProviderLogGroupsOwned } from './owned-log-group.js';

/** Whether the role of function `fnId` has an explicit Deny on `logs:CreateLogGroup`. */
function deniesLogGroupCreation(resources: Record<string, any>, fnId: string): boolean {
	const roleId = resources[fnId]?.Properties?.Role?.['Fn::GetAtt']?.[0];
	assert.ok(roleId, `${fnId} has a role in this template`);
	return Object.values(resources).some(
		(r) =>
			r.Type === 'AWS::IAM::Policy' &&
			r.Properties.Roles.some((x: { Ref?: string }) => x.Ref === roleId) &&
			r.Properties.PolicyDocument.Statement.some(
				(s: { Effect: string; Action: string | string[] }) =>
					s.Effect === 'Deny' && [s.Action].flat().includes('logs:CreateLogGroup'),
			),
	);
}

function handler(stack: cdk.Stack, id: string, logGroup: logs.ILogGroup): lambda.Function {
	return new lambda.Function(stack, id, {
		runtime: lambda.Runtime.NODEJS_22_X,
		handler: 'index.handler',
		code: lambda.Code.fromInline('exports.handler = async () => ({});'),
		logGroup,
	});
}

describe('keepProviderLogGroupsOwned', () => {
	test('denies logs:CreateLogGroup to every framework function and each handler, and nothing else', () => {
		const stack = new cdk.Stack(new cdk.App(), 'OwnedLogGroupStack');
		const logGroup = new logs.LogGroup(stack, 'Logs', { removalPolicy: cdk.RemovalPolicy.DESTROY });
		const onEvent = handler(stack, 'OnEventFn', logGroup);
		const isComplete = handler(stack, 'IsCompleteFn', logGroup);
		const other = handler(stack, 'OtherFn', logGroup);
		const provider = new cr.Provider(stack, 'Provider', {
			onEventHandler: onEvent,
			isCompleteHandler: isComplete,
			logGroup,
		});
		keepProviderLogGroupsOwned(provider, onEvent, isComplete);

		const resources = Template.fromStack(stack).toJSON().Resources as Record<string, any>;
		const functions = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
		const framework = functions.filter(([, r]) =>
			String(r.Properties.Description ?? '').startsWith('AWS CDK resource provider framework'),
		);
		// onEvent, isComplete and onTimeout.
		assert.strictEqual(framework.length, 3);
		for (const [id] of framework) assert.ok(deniesLogGroupCreation(resources, id), `${id} must deny`);
		for (const prefix of ['OnEventFn', 'IsCompleteFn']) {
			const [id] = functions.find(([fnId]) => fnId.startsWith(prefix)) ?? [];
			assert.ok(id && deniesLogGroupCreation(resources, id), `${prefix} must deny`);
		}
		const [otherId] = functions.find(([fnId]) => fnId.startsWith('OtherFn')) ?? [];
		assert.ok(otherId && !deniesLogGroupCreation(resources, otherId), 'a function not passed in keeps its policy');
		assert.ok(other);
	});
});
