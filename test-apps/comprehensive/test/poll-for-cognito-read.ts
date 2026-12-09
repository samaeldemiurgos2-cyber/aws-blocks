// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared read-after-write poller for the Auth admin e2e suite
 * (`auth-cognito-admin-sandbox.test.ts`).
 *
 * Two Cognito reads in that suite can lag the write before them:
 *
 * - Group membership. `AdminAddUserToGroup` and `AdminRemoveUserFromGroup` can
 *   return before every `AdminListGroupsForUser` read reflects the change.
 *   Cognito doesn't document read-after-write consistency for group
 *   membership, and CI has seen the read one request after a successful
 *   `addUserToGroup` come back without the new group (`expected admins in []`
 *   from `getUser`, `NotAuthorizedException: Not in group 'admins'` from
 *   `requireRole`), then pass on the same commit's re-run. That read is behind
 *   `listGroupsForUser`, `getUser().groups` and `requireRole`.
 * - `ListUsers`, behind `admin.scan`. Its API reference documents it as
 *   eventually consistent, and CI has seen a scan right after two creates
 *   return only the first user.
 *
 * A test that reads once right after one of those writes is racing Cognito,
 * not testing the code. Poll instead: re-read until the value reflects the
 * change. When the budget runs out, the last value is handed back anyway, so
 * the caller's own assertion reports what Cognito still said.
 *
 * Sibling of `poll-for-code.ts` and `poll-for-signin.ts`.
 */

export interface PollForCognitoReadOptions {
	/** How long to keep reading. Defaults to 10s; the lag CI has seen is under a second. */
	maxMs?: number;
	/** Gap between reads. Defaults to 250ms. */
	intervalMs?: number;
}

/**
 * Re-run `read` until `settled` accepts its value or `maxMs` runs out, then
 * return the last value read.
 *
 * A rejected `read` isn't retried; the rejection propagates. To wait on a guard
 * that answers stale membership with an error, wrap it so that answer becomes a
 * value (e.g. `null` for a 403).
 *
 * @example
 * ```typescript
 * await admin.authCAdminAddToGroup(secret, u, 'admins');
 * const groups = await pollForCognitoRead(() => admin.authCAdminListGroupsForUser(secret, u), (g) => g.includes('admins'));
 * assert.ok(groups.includes('admins'), `expected admins in ${JSON.stringify(groups)}`);
 * ```
 */
export async function pollForCognitoRead<T>(
	read: () => Promise<T>,
	settled: (value: T) => boolean,
	options: PollForCognitoReadOptions = {},
): Promise<T> {
	const { maxMs = 10000, intervalMs = 250 } = options;
	const start = Date.now();
	let value = await read();
	while (!settled(value) && Date.now() - start < maxMs) {
		await new Promise((resolve) => global.setTimeout(resolve, intervalMs));
		value = await read();
	}
	return value;
}
