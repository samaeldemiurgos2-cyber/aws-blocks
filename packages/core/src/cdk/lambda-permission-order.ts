// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Give the `AWS::Lambda::Permission` resources of one function an order.
 *
 * Each of them is one statement in the function's resource policy, and Lambda
 * answers a change of that policy with a 409 while another change to the function
 * is in progress. CloudFormation works on resources that don't depend on each
 * other in parallel and fails a stack delete on that 409, so the permissions of
 * one function must form a `DependsOn` chain.
 *
 * Runs at synthesis over the finished stack, so it covers the permissions of every
 * block, of `Hosting`, and the ones the app grants itself, also after `create()`.
 *
 * @internal
 */

import * as cdk from 'aws-cdk-lib';
import { Construct, type IConstruct } from 'constructs';
import { coveredStacks, isCoveredByRoot } from './blocks-roles.js';
import { referencedLogicalIds, renderedResource } from './iam-report.js';

const PERMISSION_TYPE = 'AWS::Lambda::Permission';

/**
 * Order the Lambda permissions of every function that has one in the scopes
 * covered for `root`: a backend root (see `blocks-roles.ts`), or a `Hosting`
 * construct that fronts no backend. Other functions in a stack that
 * embeds a `BlocksBackend` are left alone. A permission in a nested stack is not
 * ordered against one in its parent.
 */
export function orderLambdaPermissions(root: Construct): void {
	// CDK runs custom synthesis after prepare, which turns construct dependencies
	// into resource dependencies, and before it writes the stack's template.
	cdk.attachCustomSynthesis(new Construct(root, 'BlocksLambdaPermissionOrder'), {
		onSynthesize: () => {
			for (const stack of coveredStacks(root)) orderStackPermissions(stack, (node) => isCoveredByRoot(root, node));
		},
	});
}

function orderStackPermissions(stack: cdk.Stack, isCovered: (node: IConstruct) => boolean): void {
	const resources = new Map<string, cdk.CfnResource>();
	for (const node of stack.node.findAll()) {
		if (cdk.CfnResource.isCfnResource(node) && node.stack === stack) resources.set(stack.resolve(node.logicalId), node);
	}

	const permissionsByFunction = new Map<string, string[]>();
	for (const [id, resource] of resources) {
		if (resource.cfnResourceType !== PERMISSION_TYPE) continue;
		const key = functionKey(renderedResource(resource).Properties?.FunctionName, resources);
		const permissions = permissionsByFunction.get(key);
		if (permissions) permissions.push(id);
		else permissionsByFunction.set(key, [id]);
	}

	const dependencies = new Map<string, Set<string>>();
	const dependenciesOf = (id: string): Set<string> => {
		let ids = dependencies.get(id);
		if (!ids) {
			ids = new Set([...templateReferences(renderedResource(resources.get(id)!))].filter((ref) => resources.has(ref)));
			dependencies.set(id, ids);
		}
		return ids;
	};

	for (const permissions of permissionsByFunction.values()) {
		if (permissions.length < 2 || !permissions.some((id) => isCovered(resources.get(id)!))) continue;
		// A permission can already depend on another one, through the resource it names
		// as its source. It then reaches more of the group than that one does, so this
		// order never adds a dependency that closes a cycle.
		const reached = new Map(
			permissions.map((id) => {
				const reachable = reachableFrom(id, dependenciesOf);
				return [id, permissions.filter((other) => reachable.has(other)).length];
			}),
		);
		permissions.sort((a, b) => reached.get(a)! - reached.get(b)!);
		for (let i = 1; i < permissions.length; i++) {
			const permission = resources.get(permissions[i])!;
			const previous = resources.get(permissions[i - 1])!;
			// aws-cdk-lib before 2.262.0 has only `addDependency`, which later versions deprecate.
			if (typeof permission.addResourceDependency === 'function') permission.addResourceDependency(previous);
			else permission.addDependency(previous);
			dependenciesOf(permissions[i]).add(permissions[i - 1]);
		}
	}
}

/** One key per function, whether a permission names it directly or through an alias, a version or a function URL. */
function functionKey(functionName: unknown, resources: ReadonlyMap<string, cdk.CfnResource>): string {
	for (const id of referencedLogicalIds(functionName)) {
		const resource = resources.get(id);
		switch (resource?.cfnResourceType) {
			case 'AWS::Lambda::Function':
				return id;
			case 'AWS::Lambda::Alias':
			case 'AWS::Lambda::Version':
				return functionKey(renderedResource(resource).Properties?.FunctionName, resources);
			case 'AWS::Lambda::Url':
				return functionKey(renderedResource(resource).Properties?.TargetFunctionArn, resources);
		}
	}
	return JSON.stringify(functionName);
}

/** Every logical id a rendered resource waits for: `DependsOn`, `Ref`, `Fn::GetAtt` and `Fn::Sub`. */
function templateReferences(entry: { DependsOn?: string | string[] }): Set<string> {
	const ids = referencedLogicalIds(entry);
	for (const id of [entry.DependsOn ?? []].flat()) ids.add(id);
	addSubReferences(entry, ids);
	return ids;
}

/** Adds the ids that `Fn::Sub` placeholders name, except the variables an `Fn::Sub` defines itself. */
function addSubReferences(value: unknown, ids: Set<string>): void {
	if (!value || typeof value !== 'object') return;
	for (const [key, child] of Object.entries(value)) {
		if (key === 'Fn::Sub') {
			const [text, variables = {}] = [child].flat();
			for (const [, name] of String(text).matchAll(/\$\{([^!}][^}]*)\}/g)) {
				if (!Object.hasOwn(variables, name)) ids.add(name.split('.', 1)[0]);
			}
		}
		addSubReferences(child, ids);
	}
}

function reachableFrom(start: string, dependenciesOf: (id: string) => ReadonlySet<string>): Set<string> {
	const reachable = new Set<string>();
	const pending = [start];
	for (const id of pending) {
		for (const dependency of dependenciesOf(id)) {
			if (reachable.has(dependency)) continue;
			reachable.add(dependency);
			pending.push(dependency);
		}
	}
	return reachable;
}
