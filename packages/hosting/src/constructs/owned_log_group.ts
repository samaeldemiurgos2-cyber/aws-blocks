// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Keep a deploy-time Lambda's log group owned by the stack.
 *
 * Hosting's custom-resource handlers and the framework functions of their
 * `cr.Provider` log to a `LogGroup` the stack creates and deletes. Their roles
 * still carry `AWSLambdaBasicExecutionRole`, which allows `logs:CreateLogGroup`.
 * During `destroy()` a framework function flushes its last lines a few seconds
 * after CloudFormation has deleted its group, and that permission lets the
 * flush recreate the group outside the stack, with no retention. An explicit
 * deny keeps `CreateLogStream` / `PutLogEvents` working on the owned group and
 * turns a late flush into a dropped line instead of an orphaned group.
 *
 * The same helper as `keepProviderLogGroupsOwned` in
 * `@aws-cdk-blocks/core/cdk/internal`; hosting doesn't depend on core.
 *
 * @internal
 */

import * as iam from 'aws-cdk-lib/aws-iam';
import { Function as LambdaFunction, type IFunction } from 'aws-cdk-lib/aws-lambda';
import type { Provider } from 'aws-cdk-lib/custom-resources';

function denyLogGroupCreation(fn: IFunction): void {
  fn.role?.addToPrincipalPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      actions: ['logs:CreateLogGroup'],
      resources: ['*'],
    }),
  );
}

/**
 * Deny `logs:CreateLogGroup` to every framework function of `provider` and to
 * each of its `handlers`. Only for functions that log to a stack-owned group.
 * Throws if a CDK upgrade renames the framework's onEvent function, so the deny
 * can't silently stop applying.
 */
export function keepProviderLogGroupsOwned(provider: Provider, ...handlers: IFunction[]): void {
  if (!(provider.node.tryFindChild('framework-onEvent') instanceof LambdaFunction)) {
    throw new Error(
      `Provider '${provider.node.path}' has no 'framework-onEvent' function; aws-cdk-lib changed its provider framework layout`,
    );
  }
  const framework = provider.node.children.filter(
    (child): child is LambdaFunction => child instanceof LambdaFunction && child.node.id.startsWith('framework-'),
  );
  for (const fn of [...handlers, ...framework]) denyLogGroupCreation(fn);
}
