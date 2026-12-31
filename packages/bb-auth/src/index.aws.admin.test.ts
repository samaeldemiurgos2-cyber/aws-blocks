// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * AWS runtime — the `auth.admin` engine beyond the command shapes the ported
 * pinned (`index.aws.groups.test.ts`): every lifecycle command's exact input,
 * pagination of `listUsersInGroup` / `scan`, `getUser` → `null` (never
 * `UserNotFoundException`), group narrowing, `revokeUserSessions`' session-row
 * deletion, and the unmasked error contract inside the trust boundary.
 * Harness: `test-support/aws-harness.ts`.
 */

import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { ApiError } from '@aws-cdk-blocks/core';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { AdminDeleteSoftwareTokenCommand } from './engines/admin-delete-software-token.js';
import { cognitoAdminEngine } from './engines/native-cognito-admin.js';
import { clientMessageFor } from './error-mapping.js';
import { AuthErrors } from './index.aws.js';
import { Browser, cognitoError, makeAwsAuth, signInAs, TEST_POOL_ID, wireView } from './test-support/aws-harness.js';

beforeEach(() => rmSync('.cdk-blocks/local/data', { recursive: true, force: true }));
afterEach(() => rmSync('.cdk-blocks/local/data', { recursive: true, force: true }));

async function rejection(p: Promise<unknown>): Promise<unknown> {
	return p.then(
		() => assert.fail('expected rejection'),
		(e: unknown) => e,
	);
}

const user = (Username: string, extra: Record<string, unknown> = {}) => ({
	Username,
	Enabled: true,
	Attributes: [{ Name: 'sub', Value: `sub-${Username}` }],
	...extra,
});

describe('AWS admin — lifecycle command shapes', () => {
	test('deleteUser / disableUser / enableUser / resetUserPassword send the pool and the user', async () => {
		const h = makeAwsAuth({ admin: { actions: ['lifecycle'] } });
		for (const c of ['AdminDeleteUser', 'AdminDisableUser', 'AdminEnableUser', 'AdminResetUserPassword']) {
			h.on(`${c}Command`, () => ({}));
		}
		await h.auth.admin.deleteUser('bob');
		await h.auth.admin.disableUser('bob');
		await h.auth.admin.enableUser('bob');
		await h.auth.admin.resetUserPassword('bob');
		const input = { UserPoolId: TEST_POOL_ID, Username: 'bob' };
		assert.deepStrictEqual(h.sent, [
			{ name: 'AdminDeleteUserCommand', input },
			{ name: 'AdminDisableUserCommand', input },
			{ name: 'AdminEnableUserCommand', input },
			{ name: 'AdminResetUserPasswordCommand', input },
		]);
	});

	test('setUserPassword sends Permanent (default false)', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminSetUserPasswordCommand', () => ({}));
		await h.auth.admin.setUserPassword('bob', 'Temp!1234');
		await h.auth.admin.setUserPassword('bob', 'Final!1234', { permanent: true });
		assert.deepStrictEqual(
			h.sent.map((c) => c.input),
			[
				{ UserPoolId: TEST_POOL_ID, Username: 'bob', Password: 'Temp!1234', Permanent: false },
				{ UserPoolId: TEST_POOL_ID, Username: 'bob', Password: 'Final!1234', Permanent: true },
			],
		);
	});

	test('createUser with no init sends only the pool and the user (Cognito generates the temporary password)', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminCreateUserCommand', () => ({ User: user('bob') }));
		const u = await h.auth.admin.createUser('bob');
		assert.deepStrictEqual(h.sent, [
			{ name: 'AdminCreateUserCommand', input: { UserPoolId: TEST_POOL_ID, Username: 'bob' } },
		]);
		assert.deepStrictEqual(u, {
			username: 'bob',
			userSub: 'sub-bob',
			enabled: true,
			attributes: { sub: 'sub-bob' },
			groups: [],
		});
	});

	test('createUser for an existing user → 409 UsernameExists, unmasked', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminCreateUserCommand', () => {
			throw cognitoError('UsernameExistsException', 'User account already exists');
		});
		const e = await rejection(h.auth.admin.createUser('bob'));
		assert.deepStrictEqual(wireView(e), {
			code: 409,
			// the name's fixed message; Cognito's text is logged server-side.
			message: clientMessageFor(AuthErrors.UserAlreadyExists),
			name: AuthErrors.UserAlreadyExists,
			retriable: false,
		});
	});
});

describe('AWS admin — getUser', () => {
	test('narrows live groups to the declared set and reads every group page', async () => {
		const h = makeAwsAuth({ users: { groups: ['admins', 'editors'] }, admin: {} });
		h.on('AdminGetUserCommand', () => ({
			Username: 'bob',
			Enabled: true,
			UserAttributes: [{ Name: 'sub', Value: 'sub-bob' }],
		}));
		h.on('AdminListGroupsForUserCommand', (input) =>
			input.NextToken
				? { Groups: [{ GroupName: 'editors' }] }
				: { Groups: [{ GroupName: 'admins' }, { GroupName: 'undeclared' }], NextToken: 'g2' },
		);
		const u = await h.auth.admin.getUser('bob');
		assert.deepStrictEqual(u?.groups, ['admins', 'editors']);
		assert.deepStrictEqual(h.sent.slice(1), [
			{ name: 'AdminListGroupsForUserCommand', input: { UserPoolId: TEST_POOL_ID, Username: 'bob' } },
			{
				name: 'AdminListGroupsForUserCommand',
				input: { UserPoolId: TEST_POOL_ID, Username: 'bob', NextToken: 'g2' },
			},
		]);
	});

	test('a user deleted between the two reads is null too', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminGetUserCommand', () => ({ Username: 'bob', UserAttributes: [] }));
		h.on('AdminListGroupsForUserCommand', () => {
			throw cognitoError('UserNotFoundException', 'User does not exist.');
		});
		assert.strictEqual(await h.auth.admin.getUser('bob'), null);
	});

	test('any other failure is mapped, not swallowed (no $metadata, cause not enumerable)', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminGetUserCommand', () => {
			throw cognitoError('TooManyRequestsException', 'Rate exceeded');
		});
		const e = await rejection(h.auth.admin.getUser('bob'));
		assert.ok(e instanceof ApiError);
		assert.deepStrictEqual(wireView(e), {
			code: 429,
			// the name's fixed message; Cognito's text is logged server-side.
			message: clientMessageFor(AuthErrors.TooManyRequests),
			name: AuthErrors.TooManyRequests,
			retriable: false,
		});
		assert.ok(!Object.keys(e).includes('cause'));
		assert.ok(!JSON.stringify(e).includes('$metadata'));
	});
});

describe('AWS admin — pagination', () => {
	test('listUsersInGroup follows NextToken and returns every member', async () => {
		const h = makeAwsAuth({ users: { groups: ['admins'] }, admin: {} });
		h.on('ListUsersInGroupCommand', (input) =>
			input.NextToken ? { Users: [user('b2')] } : { Users: [user('b1')], NextToken: 'n2' },
		);
		const members = await h.auth.admin.listUsersInGroup('admins');
		assert.deepStrictEqual(
			members.map((m) => m.username),
			['b1', 'b2'],
		);
		assert.deepStrictEqual(
			h.sent.map((c) => c.input),
			[
				{ UserPoolId: TEST_POOL_ID, GroupName: 'admins' },
				{ UserPoolId: TEST_POOL_ID, GroupName: 'admins', NextToken: 'n2' },
			],
		);
	});

	test('listUsersInGroup for an unknown group → 404 ResourceNotFound (GroupNotFound)', async () => {
		const h = makeAwsAuth({ users: { groups: ['admins'] }, admin: {} });
		h.on('ListUsersInGroupCommand', () => {
			throw cognitoError('ResourceNotFoundException', 'Group not found.');
		});
		const e = await rejection(h.auth.admin.listUsersInGroup('admins'));
		assert.strictEqual(wireView(e).name, AuthErrors.GroupNotFound);
		assert.strictEqual(wireView(e).code, 404);
	});

	test('listGroupsForUser pages AdminListGroupsForUser and narrows to the declared groups', async () => {
		const h = makeAwsAuth({ users: { groups: ['admins', 'editors'] }, admin: { actions: ['groups'] } });
		h.on('AdminListGroupsForUserCommand', (input) =>
			input.NextToken
				? { Groups: [{ GroupName: 'editors' }] }
				: { Groups: [{ GroupName: 'admins' }, { GroupName: 'other' }], NextToken: 't2' },
		);
		assert.deepStrictEqual(await h.auth.admin.listGroupsForUser('bob'), ['admins', 'editors']);
		assert.deepStrictEqual(h.sentNames(), ['AdminListGroupsForUserCommand', 'AdminListGroupsForUserCommand']);
	});

	test('scan with no filter sends no Filter; an exact match uses =', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('ListUsersCommand', () => ({ Users: [user('b1', { Enabled: false })] }));
		const all = await Array.fromAsync(h.auth.admin.scan());
		const exact = await Array.fromAsync(h.auth.admin.scan({ attribute: 'username', match: 'equals', value: 'b1' }));
		assert.deepStrictEqual(all, [
			{ username: 'b1', userSub: 'sub-b1', enabled: false, attributes: { sub: 'sub-b1' } },
		]);
		assert.strictEqual(exact.length, 1);
		assert.deepStrictEqual(
			h.sent.map((c) => c.input),
			[
				{ UserPoolId: TEST_POOL_ID, Limit: 60 },
				{ UserPoolId: TEST_POOL_ID, Limit: 60, Filter: 'username = "b1"' },
			],
		);
	});
});

describe('AWS admin — scan filter encoding (CodeQL)', () => {
	test('a quote or a backslash in the value, or an unsearchable attribute, is refused at the call site and sends nothing', async () => {
		const h = makeAwsAuth({ admin: {} });
		for (const filter of [
			// Cognito does not honour the documented `\"` escape: the value would end at the quote.
			{ attribute: 'email', match: 'startsWith', value: 'a"b' },
			{ attribute: 'email', match: 'equals', value: 'x\\' },
			{ attribute: 'email" or username ^= "', match: 'equals', value: 'x' },
		] as const) {
			assert.throws(
				() => h.auth.admin.scan(filter),
				(e: unknown) => e instanceof ApiError && e.name === AuthErrors.InvalidParameter && e.status === 400,
				JSON.stringify(filter),
			);
		}
		assert.deepStrictEqual(h.sent, []);
	});
});

describe('AWS admin — scan filter is checked once and then frozen', () => {
	test('mutating the filter after scan() but before iteration changes nothing that is sent', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('ListUsersCommand', () => ({ Users: [] }));
		const filter: { attribute: string; match: 'equals' | 'startsWith'; value: string } = {
			attribute: 'email',
			match: 'equals',
			value: 'ok',
		};
		const it = h.auth.admin.scan(filter);
		filter.value = 'x\\" or username ^= "';
		filter.attribute = 'custom:department';
		await Array.fromAsync(it);
		assert.deepStrictEqual(
			h.sent.map((c) => c.input),
			[{ UserPoolId: TEST_POOL_ID, Limit: 60, Filter: 'email = "ok"' }],
		);
	});
});

describe('AWS admin — revokeUserSessions', () => {
	test('revokes upstream, then deletes only that user’s session rows (immediate)', async () => {
		const h = makeAwsAuth({ admin: {} });
		const alice = new Browser();
		const carol = new Browser();
		const aliceSid = await signInAs(h, alice, 'alice');
		const carolSid = await signInAs(h, carol, 'carol');
		h.on('AdminUserGlobalSignOutCommand', () => ({}));
		await h.auth.admin.revokeUserSessions('alice');
		assert.deepStrictEqual(h.sent, [
			{ name: 'AdminUserGlobalSignOutCommand', input: { UserPoolId: TEST_POOL_ID, Username: 'alice' } },
		]);
		assert.strictEqual(await h.lookupSession(aliceSid), null);
		assert.ok(await h.lookupSession(carolSid));
		assert.strictEqual(await alice.request((ctx) => h.auth.getCurrentUser(ctx)), null);
	});

	test('a failed AdminUserGlobalSignOut deletes no session row', async () => {
		const h = makeAwsAuth({ admin: {} });
		const alice = new Browser();
		const sid = await signInAs(h, alice, 'alice');
		h.on('AdminUserGlobalSignOutCommand', () => {
			throw cognitoError('UserNotFoundException', 'User does not exist.');
		});
		const e = await rejection(h.auth.admin.revokeUserSessions('alice'));
		assert.strictEqual(wireView(e).code, 404);
		assert.ok(await h.lookupSession(sid));
	});
});

describe('AWS admin — deleteUserSoftwareToken', () => {
	test('sends AdminDeleteSoftwareToken with the pool and the user', async () => {
		const h = makeAwsAuth({ admin: { actions: ['lifecycle'] } });
		h.on('AdminDeleteSoftwareTokenCommand', () => ({}));
		assert.strictEqual(await h.auth.admin.deleteUserSoftwareToken('bob@example.com'), undefined);
		assert.deepStrictEqual(h.sent, [
			{
				name: 'AdminDeleteSoftwareTokenCommand',
				input: { UserPoolId: TEST_POOL_ID, Username: 'bob@example.com' },
			},
		]);
	});

	test('a user with no software token succeeds (Cognito’s ResourceNotFoundException is absorbed)', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminDeleteSoftwareTokenCommand', () => {
			throw cognitoError(
				'ResourceNotFoundException',
				'Software token MFA has not been configured for this user.',
			);
		});
		await h.auth.admin.deleteUserSoftwareToken('bob');
		await h.auth.admin.deleteUserSoftwareToken('bob');
		assert.strictEqual(h.sent.length, 2);
	});

	test('a user pool that does not exist → 404 ResourceNotFound, not absorbed', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminDeleteSoftwareTokenCommand', () => {
			throw cognitoError('ResourceNotFoundException', 'User pool us-east-1_AAAAAAAAA does not exist.');
		});
		const e = await rejection(h.auth.admin.deleteUserSoftwareToken('bob'));
		assert.deepStrictEqual([wireView(e).name, wireView(e).code], [AuthErrors.GroupNotFound, 404]);
	});

	test('an unknown user → 404 UserNotFound, unmasked', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminDeleteSoftwareTokenCommand', () => {
			throw cognitoError('UserNotFoundException', 'User does not exist.');
		});
		const e = await rejection(h.auth.admin.deleteUserSoftwareToken('nobody'));
		assert.deepStrictEqual([wireView(e).name, wireView(e).code], [AuthErrors.UserNotFound, 404]);
	});

	test('any other failure is mapped, not swallowed (no $metadata, cause not enumerable)', async () => {
		const h = makeAwsAuth({ admin: {} });
		h.on('AdminDeleteSoftwareTokenCommand', () => {
			throw cognitoError('TooManyRequestsException', 'Rate exceeded');
		});
		const e = await rejection(h.auth.admin.deleteUserSoftwareToken('bob'));
		assert.ok(e instanceof ApiError);
		assert.strictEqual(wireView(e).name, AuthErrors.TooManyRequests);
		assert.ok(!Object.keys(e).includes('cause'));
		assert.ok(!JSON.stringify(e).includes('$metadata'));
	});

	test('a username Cognito refuses is rejected with InvalidParameter before any call', async () => {
		const h = makeAwsAuth({ admin: {} });
		for (const username of ['', 'bob smith', 'x'.repeat(129)]) {
			const e = await rejection(h.auth.admin.deleteUserSoftwareToken(username));
			assert.deepStrictEqual([wireView(e).name, wireView(e).code], [AuthErrors.InvalidParameter, 400], username);
		}
		assert.deepStrictEqual(h.sent, []);
	});

	test('withheld by admin.actions: 403 at runtime, before any call', async () => {
		const h = makeAwsAuth({ admin: { actions: ['groups'] } });
		// An untyped caller reaching past the compile-time gate.
		const method: unknown = Reflect.get(h.auth.admin, 'deleteUserSoftwareToken');
		assert.ok(typeof method === 'function');
		const e = await rejection(Promise.resolve(Reflect.apply(method, h.auth.admin, ['bob'])));
		assert.deepStrictEqual([wireView(e).name, wireView(e).code], [AuthErrors.NotAuthorized, 403]);
		assert.deepStrictEqual(h.sent, []);
	});
});

describe('AWS admin — AdminDeleteSoftwareToken on the wire', () => {
	/** A real SDK client whose HTTP layer records the request and answers `status` / `body`. */
	function wireClient(status: number, body: object) {
		const requests: { headers: Record<string, string>; body: string | Uint8Array }[] = [];
		const client = new CognitoIdentityProviderClient({
			region: 'us-east-1',
			credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
			requestHandler: {
				handle: async (request: { headers: Record<string, string>; body: string | Uint8Array }) => {
					requests.push(request);
					return {
						response: {
							statusCode: status,
							headers: { 'content-type': 'application/x-amz-json-1.1' },
							body: Readable.from([Buffer.from(JSON.stringify(body))]),
						},
					};
				},
			},
		});
		const engine = cognitoAdminEngine({
			client: () => client,
			userPoolId: () => TEST_POOL_ID,
			listGroups: async () => [],
		});
		return { client, engine, requests };
	}

	test('sends the operation, the pool and the user, and signs the operation header', async () => {
		const { engine, requests } = wireClient(200, {});
		await engine.deleteSoftwareToken('bob');
		assert.strictEqual(requests.length, 1);
		const [{ headers, body }] = requests;
		assert.strictEqual(headers['x-amz-target'], 'AWSCognitoIdentityProviderService.AdminDeleteSoftwareToken');
		assert.deepStrictEqual(JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body)), {
			UserPoolId: TEST_POOL_ID,
			Username: 'bob',
		});
		assert.match(headers.authorization, /SignedHeaders=[^,]*x-amz-target/);
	});

	test('Cognito’s errors keep their name: no token is absorbed, an unknown user is thrown', async () => {
		const noToken = wireClient(400, {
			__type: 'ResourceNotFoundException',
			message: 'Software token MFA has not been configured for this user.',
		});
		await noToken.engine.deleteSoftwareToken('bob');
		const unknown = wireClient(400, { __type: 'UserNotFoundException', message: 'User does not exist.' });
		await assert.rejects(unknown.engine.deleteSoftwareToken('nobody'), { name: 'UserNotFoundException' });
	});

	test('a request the SDK serialized differently is refused before it is sent', async () => {
		const { client, requests } = wireClient(200, {});
		// Another protocol names the operation elsewhere: no `X-Amz-Target`.
		client.middlewareStack.add(
			(next) => async (args) => {
				if (typeof args.request === 'object' && args.request !== null && 'headers' in args.request) {
					args.request.headers = {};
				}
				return next(args);
			},
			{ step: 'build', priority: 'high' },
		);
		const command = new AdminDeleteSoftwareTokenCommand({ UserPoolId: TEST_POOL_ID, Username: 'bob' });
		await assert.rejects(client.send(command), /did not serialize the request as expected/);
		assert.strictEqual(requests.length, 0);
	});

	test('the command is not imported from the SDK, whose copy in the Lambda runtime may not have it', async () => {
		const sdk = await import('@aws-sdk/client-cognito-identity-provider');
		assert.ok(
			!(
				new AdminDeleteSoftwareTokenCommand({ UserPoolId: 'p', Username: 'u' }) instanceof
				sdk.AdminDeleteSoftwareTokenCommand
			),
		);
		const source = await readFile(new URL('./engines/native-cognito-admin.js', import.meta.url), 'utf8');
		const fromSdk = source.match(/import \{([^}]*)\} from '@aws-sdk\/client-cognito-identity-provider'/)?.[1] ?? '';
		assert.match(fromSdk, /AdminGetUserCommand/);
		assert.doesNotMatch(fromSdk, /AdminDeleteSoftwareTokenCommand/);
	});
});
