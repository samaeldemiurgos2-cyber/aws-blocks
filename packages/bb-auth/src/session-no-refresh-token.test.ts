// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A directly federated OIDC sign-in whose provider issues no refresh token
 * (Google without `access_type=offline`, Facebook, LinkedIn outside its partner
 * programmes):
 *
 * - by default the session ends when the provider's token expires (pinned);
 * - with the provider's `keepSessionWithoutRefreshToken: true` it lasts
 *   `session.ttlSeconds` from sign-in, the block never tries a refresh, and
 *   the cookie and the row's store TTL end with it;
 * - the block decides from the provider's current configuration: once the
 *   option is turned off, the provider removed, or its `issuer` changed, such
 *   a session ends when its stored provider token has expired, as by default.
 *
 * A provider that does issue refresh tokens still refreshes, and a bare
 * OAuth 2.0 session still re-validates its access token against userinfo.
 *
 * Driven over real HTTP: the sign-in and callback routes, the real direct
 * engine and a fake IdP, on the local entry. The AWS entry runs the same
 * engine and session code; it only refuses a plain-HTTP issuer like this
 * test's fake IdP.
 */

import assert from 'node:assert';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, type TestContext, test } from 'node:test';
import { clearRouteRegistry } from '@aws-cdk-blocks/core';
import { AuthErrors } from './errors.js';
import { Auth, customOauth2 } from './index.mock.js';
import { SESSION_STORE_ID } from './session-store-id.js';
import { FakeIdp } from './test-support/fake-idp.js';
import { location, type RouteServer, startRouteServer, TestBrowser } from './test-support/route-server.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const TTL_SECONDS = 7 * 86_400;

let server: RouteServer;
const idp = new FakeIdp();
let counter = 0;

before(async () => {
	server = await startRouteServer();
	await idp.start();
});
after(async () => {
	await server.close();
	await idp.close();
});
beforeEach(() => {
	clearRouteRegistry();
	idp.overrides = {};
	idp.requests.length = 0;
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
});
afterEach(() => rmSync('.cdk-blocks/local/data', { recursive: true, force: true }));

/** A `store: 'builtin'` block with one OIDC provider (`okta`) and one bare OAuth 2.0 provider (`gh`). */
function makeAuth(opts: { keep?: boolean; rootId?: string; withOkta?: boolean; issuer?: string } = {}) {
	const okta = { type: 'oidc', issuer: opts.issuer ?? idp.issuer, clientId: 'client-1' } as const;
	return new Auth({ id: opts.rootId ?? `norefresh${process.pid}x${++counter}` }, 'auth', {
		store: 'builtin',
		session: { ttlSeconds: TTL_SECONDS },
		providers: {
			...(opts.withOkta === false
				? {}
				: { okta: opts.keep === undefined ? okta : { ...okta, keepSessionWithoutRefreshToken: opts.keep } }),
			gh: customOauth2({
				name: 'gh',
				clientId: 'client-1',
				scopes: ['read:user'],
				endpoints: {
					authorization: `${idp.issuer}/authorize`,
					token: `${idp.issuer}/token`,
					userInfo: `${idp.issuer}/userinfo`,
				},
				mapClaims: (raw) => ({
					providerSub: String(typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'sub') : ''),
					email: null,
					name: null,
				}),
			}),
		},
	});
}

/** The same block (same root id, so the same session store and secret), rebuilt with other options. */
function rebuild(auth: ReturnType<typeof makeAuth>, opts: { keep?: boolean; withOkta?: boolean; issuer?: string }) {
	clearRouteRegistry();
	return makeAuth({ ...opts, rootId: auth.parent.id });
}

/** Sign in through the routes; returns the browser and the session cookie's `Set-Cookie` line. */
async function signIn(auth: ReturnType<typeof makeAuth>, provider: 'okta' | 'gh' = 'okta') {
	const b = new TestBrowser();
	const start = await b.fetch(`${server.origin}/cdk-blocks/auth/signin/${provider}`);
	const code = idp.authorize(location(start, server.origin), 'user-1', { email: 'ada@example.com' });
	const state = new URL(location(start, server.origin)).searchParams.get('state') ?? '';
	const callback = await b.fetch(`${server.origin}/cdk-blocks/auth/callback?code=${code}&state=${state}`);
	assert.strictEqual(callback.status, 302, 'the callback signs in');
	const cookie = callback.headers.getSetCookie().find((l) => l.startsWith(`auth_${auth.fullId}=`));
	assert.ok(cookie, 'a session cookie');
	return { b, cookie };
}

/** The store TTL stamped on the single session row in the local store file, seconds since the epoch. */
function storedRowTtl(auth: ReturnType<typeof makeAuth>): number {
	const file = join('.cdk-blocks/local/data', `${auth.fullId}-${SESSION_STORE_ID}`, 'store.json');
	const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
	const items: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'items') : undefined;
	assert.ok(Array.isArray(items) && items.length === 1, 'one session row');
	const ttl: unknown = Reflect.get(items[0], '_bkv_ttl');
	assert.ok(typeof ttl === 'number', 'the row carries a store TTL');
	return ttl;
}

const refreshGrants = () => idp.requests.filter((r) => r.form.get('grant_type') === 'refresh_token').length;
const userInfoCalls = () => idp.requests.filter((r) => r.path === '/userinfo').length;

function clock(t: TestContext): (ms: number) => void {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	return (ms) => t.mock.timers.tick(ms);
}

describe('a direct OIDC session without a refresh token', () => {
	test('by default it ends when the provider token expires, though its cookie says ttlSeconds', async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth();
		const { b, cookie } = await signIn(auth);
		const advance = clock(t);
		assert.match(cookie, new RegExp(`Max-Age=${TTL_SECONDS}(;|$)`));
		advance(30 * 60_000);
		assert.ok(await auth.getCurrentUser(b.context(server.origin)), 'within the token lifetime');
		advance(90 * 60_000);
		await assert.rejects(auth.requireAuth(b.context(server.origin)), {
			name: AuthErrors.NotAuthenticated,
			status: 401,
		});
		assert.strictEqual(refreshGrants(), 0, 'nothing to refresh with');
	});

	test('by default, with an opaque access token that outlives the ID token, it ends when the ID token expires', async (t) => {
		// The fake IdP's access token is opaque and lasts an hour.
		idp.overrides = { omitRefreshToken: true, idTokenExpiresIn: 30 * 60 };
		const auth = makeAuth();
		const { b } = await signIn(auth);
		const advance = clock(t);
		advance(20 * 60_000);
		assert.ok(await auth.getCurrentUser(b.context(server.origin)), 'within the ID token lifetime');
		advance(25 * 60_000);
		assert.strictEqual(await auth.getCurrentUser(b.context(server.origin)), null, 'not after it');
	});

	test('with keepSessionWithoutRefreshToken it lasts session.ttlSeconds from sign-in, never refreshed', async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const signedInAt = Date.now();
		const { b, cookie } = await signIn(auth);
		const advance = clock(t);

		// The cookie and the row's store TTL both say `ttlSeconds`.
		assert.match(cookie, new RegExp(`Max-Age=${TTL_SECONDS}(;|$)`));
		const ttl = storedRowTtl(auth);
		assert.ok(Math.abs(ttl * 1000 - (signedInAt + TTL_SECONDS * 1000)) < 60_000, 'row TTL = sign-in + ttlSeconds');

		// Past the tokens' hour: still signed in, and nothing tried a refresh it has no token for.
		advance(2 * HOUR);
		const user = await auth.requireAuth(b.context(server.origin));
		assert.strictEqual(user.userId, `${idp.issuer}:user-1`);
		const forced = await auth.getAuthSession(b.context(server.origin), { forceRefresh: true });
		assert.strictEqual(forced.userSub, `${idp.issuer}:user-1`, 'forceRefresh does not end it either');
		advance(5 * DAY);
		assert.ok(await auth.getCurrentUser(b.context(server.origin)), 'still signed in after five days');
		assert.strictEqual(refreshGrants(), 0, 'no refresh grant was sent');

		// A fixed limit: use did not extend it.
		advance(2 * DAY);
		await assert.rejects(auth.requireAuth(b.context(server.origin)), {
			name: AuthErrors.NotAuthenticated,
			status: 401,
		});
	});

	test('with the option on, a sign-in that got a refresh token still refreshes once its tokens expire', async (t) => {
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth);
		const advance = clock(t);
		advance(2 * HOUR);
		assert.ok(await auth.getCurrentUser(b.context(server.origin)));
		assert.strictEqual(refreshGrants(), 1, 'one refresh grant');
	});

	test('a bare OAuth 2.0 session still re-validates its access token against userinfo once it is due', async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth, 'gh');
		const before = userInfoCalls();
		const advance = clock(t);
		advance(2 * HOUR);
		const user = await auth.getCurrentUser(b.context(server.origin));
		assert.strictEqual(user?.userId, 'oauth2:gh:user-1');
		assert.strictEqual(userInfoCalls(), before + 1, 'one userinfo probe');
	});

	test('turning the option off ends its sessions once their provider token has expired', async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth);
		const off = rebuild(auth, { keep: false });
		const advance = clock(t);
		advance(30 * 60_000);
		assert.ok(await off.getCurrentUser(b.context(server.origin)), 'within the token lifetime');
		advance(90 * 60_000);
		assert.strictEqual(await off.getCurrentUser(b.context(server.origin)), null, 'not after it');
		assert.strictEqual(refreshGrants(), 0);
	});

	test("a removed provider's kept sessions follow the default: they end once their token has expired", async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth);
		const without = rebuild(auth, { withOkta: false });
		const advance = clock(t);
		assert.ok(await without.getCurrentUser(b.context(server.origin)), 'within the token lifetime');
		advance(2 * HOUR);
		assert.strictEqual(await without.getCurrentUser(b.context(server.origin)), null, 'not after it');
	});

	test("changing the provider's issuer ends the old issuer's kept sessions once their token has expired", async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth);
		const moved = rebuild(auth, { keep: true, issuer: 'http://127.0.0.1:9/other' });
		const advance = clock(t);
		advance(30 * 60_000);
		assert.ok(await moved.getCurrentUser(b.context(server.origin)), 'within the token lifetime');
		advance(90 * 60_000);
		assert.strictEqual(await moved.getCurrentUser(b.context(server.origin)), null, 'not after it');
	});

	test('a trailing slash added to the configured issuer is the same issuer: the session is kept', async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth({ keep: true });
		const { b } = await signIn(auth);
		const same = rebuild(auth, { keep: true, issuer: `${idp.issuer}/` });
		const advance = clock(t);
		advance(2 * HOUR);
		assert.ok(await same.getCurrentUser(b.context(server.origin)));
	});

	test("by default, a removed provider's session is served until its token expires, as before", async (t) => {
		idp.overrides = { omitRefreshToken: true };
		const auth = makeAuth();
		const { b } = await signIn(auth);
		const without = rebuild(auth, { withOkta: false });
		const advance = clock(t);
		assert.ok(await without.getCurrentUser(b.context(server.origin)), 'within the token lifetime');
		advance(2 * HOUR);
		assert.strictEqual(await without.getCurrentUser(b.context(server.origin)), null, 'not after it');
	});
});
