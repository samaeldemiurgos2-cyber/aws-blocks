// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Which CloudFormation stacks one E2E checkout deployed, shared by
// e2e-teardown.mjs (which deletes them) and e2e-stack-wait.mjs (which lists
// them again in E2E Teardown Verify, so a stack the teardown did not hand over
// is still waited for). See e2e-teardown.mjs for the naming rules.

// Every status but DELETE_COMPLETE, so ListStacks skips the 90 days of deleted ones.
export const LIVE_STATUSES = [
	'CREATE_IN_PROGRESS',
	'CREATE_FAILED',
	'CREATE_COMPLETE',
	'ROLLBACK_IN_PROGRESS',
	'ROLLBACK_FAILED',
	'ROLLBACK_COMPLETE',
	'DELETE_IN_PROGRESS',
	'DELETE_FAILED',
	'UPDATE_IN_PROGRESS',
	'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
	'UPDATE_COMPLETE',
	'UPDATE_FAILED',
	'UPDATE_ROLLBACK_IN_PROGRESS',
	'UPDATE_ROLLBACK_FAILED',
	'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS',
	'UPDATE_ROLLBACK_COMPLETE',
	'REVIEW_IN_PROGRESS',
	'IMPORT_IN_PROGRESS',
	'IMPORT_COMPLETE',
	'IMPORT_ROLLBACK_IN_PROGRESS',
	'IMPORT_ROLLBACK_FAILED',
	'IMPORT_ROLLBACK_COMPLETE',
];

// The apps write an id of at least 6 characters with a random part; anything
// shorter could match another run's stack.
export const validId = (id) => /^[A-Za-z0-9-]{6,}$/.test(id);
export const validSuffix = (suffix) => /^[A-Za-z0-9-]+$/.test(suffix);

// A test for the stack names of the checkout with sandbox id `id` and, when
// set, BLOCKS_STACK_SUFFIX `suffix`. `salt` is the production form's token
// (`<suffix>-<random half of the id>`), or '' when there is none. Throws for an
// id or suffix that fails validId / validSuffix: both go into a RegExp.
export function stackMatcher(id, suffix = '') {
	if (!validId(id) || (suffix && !validSuffix(suffix))) throw new Error(`Not a sandbox id and suffix: '${id}@${suffix}'`);
	const token = (t) => new RegExp(`(^|-)${t}(-|$)`);
	const [idToken, suffixToken] = [token(id), suffix && token(suffix)];
	// The random half of the id, matched only right after the suffix.
	const random = id.slice(id.lastIndexOf('-') + 1);
	const salt = suffixToken && /^[A-Za-z0-9]{6,}$/.test(random) ? `${suffix}-${random}` : '';
	const saltToken = salt && token(salt);
	const ours = (name) =>
		(idToken.test(name) || (saltToken && saltToken.test(name))) && (!suffixToken || suffixToken.test(name));
	return { ours, salt };
}
