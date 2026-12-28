// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Keep a deploy-time Lambda's log group owned by the stack.
 *
 * A block's deploy-time Lambdas (a custom resource's handlers plus the
 * framework functions its `cr.Provider` creates: onEvent, and isComplete and
 * onTimeout when it polls) log to a `logs.LogGroup` the stack creates and
 * deletes. Their roles still carry `AWSLambdaBasicExecutionRole`, which allows
 * `logs:CreateLogGroup`. During `destroy()` a framework function flushes its
 * last lines a few seconds after CloudFormation has deleted its group, and that
 * permission lets the flush recreate the group outside the stack, with no
 * retention, where it outlives the stack. An explicit deny keeps
 * `CreateLogStream` / `PutLogEvents` working on the owned group and turns a late
 * flush into a dropped line instead of an orphaned group.
 *
 * Only call it for functions that log to a group the stack owns (`logGroup`):
 * a function on Lambda's default `/aws/lambda/<fn>` group needs
 * `CreateLogGroup` to log at all.
 *
 * @internal
 */

import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as cr from 'aws-cdk-lib/custom-resources';

/** Deny `logs:CreateLogGroup` to `fn`'s role. A no-op for a function without one. */
function denyLogGroupCreation(fn: lambda.IFunction): void {
	fn.role?.addToPrincipalPolicy(
		new iam.PolicyStatement({
			effect: iam.Effect.DENY,
			actions: ['logs:CreateLogGroup'],
			resources: ['*'],
		}),
	);
}

/**
 * The framework functions a `cr.Provider` creates for itself (construct ids
 * `framework-onEvent`, and `framework-isComplete` / `framework-onTimeout` when
 * it polls). Throws if a CDK upgrade renames the onEvent one, so the deny can't
 * silently stop applying.
 */
function providerFrameworkFunctions(provider: cr.Provider): lambda.Function[] {
	if (!(provider.node.tryFindChild('framework-onEvent') instanceof lambda.Function)) {
		throw new Error(
			`cr.Provider '${provider.node.path}' has no 'framework-onEvent' function; aws-cdk-lib changed its provider framework layout`,
		);
	}
	return provider.node.children.filter(
		(child): child is lambda.Function => child instanceof lambda.Function && child.node.id.startsWith('framework-'),
	);
}

/**
 * {@link denyLogGroupCreation} for every framework function of `provider` and
 * for each of its `handlers` (the onEvent / isComplete functions it calls).
 */
export function keepProviderLogGroupsOwned(provider: cr.Provider, ...handlers: lambda.IFunction[]): void {
	for (const fn of [...handlers, ...providerFrameworkFunctions(provider)]) denyLogGroupCreation(fn);
}
