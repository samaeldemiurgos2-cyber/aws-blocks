// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `exposeProviderTokens`: a directly federated provider (`store: 'builtin'`)
 * hands the token endpoint's refresh and access tokens to `onSignIn`'s third
 * argument, so an app can keep the refresh token and revoke it later (Sign in
 * with Apple at account deletion). Opted out, `onSignIn` gets no tokens. Either
 * way, no token reaches the browser: not in the callback, the session read,
 * the `/exchange` answer (without `allowBearerAuth`), the auth state or the
 * session cookie. The local entry and the AWS entry (a sandbox's stub IdP,
 * offline through the fake gateway) behave the same.
 */

import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { _resetConfigCache, clearRouteRegistry } from '@aws-cdk-blocks/core';
import { stubIdpConfigKeys } from './cdk/contract.js';
import { pkceChallenge } from './engines/federation-direct.js';
import { Auth as AwsAuth, stubIdp as awsStubIdp } from './index.aws.js';
import { Auth as MockAuth, stubIdp as mockStubIdp } from './index.mock.js';
import { findInvalidAuthOptions, findStoreConflicts, findUnknownAuthOptions } from './option-validation.js';
import { type FakeGateway, installFakeGateway } from './test-support/gateway.js';
import { location, TestBrowser } from './test-support/route-server.js';
import type { AuthenticatedUser, BuiltinAuthOptions, SignInDetails, StubUser } from './types.js';

const ALICE: StubUser = { sub: 'u-1', email: 'alice@example.com', name: 'Alice' };

const ENV_KEYS = ['BLOCKS_DEPLOYMENT_TYPE', 'BLOCKS_CONFIG_BUCKET', 'BLOCKS_CONFIG_KEY'] as const;
const prevEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
let gw: FakeGateway;
let n = 0;
let rootId = '';

beforeEach(() => {
	for (const key of ENV_KEYS) prevEnv[key] = process.env[key];
	// The AWS entry serves the stub IdP only on a sandbox deployment.
	process.env.BLOCKS_DEPLOYMENT_TYPE = 'sandbox';
	clearRouteRegistry();
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	rmSync('.bb-data', { recursive: true, force: true });
	gw = installFakeGateway();
	rootId = `ptok${process.pid}x${++n}`;
	process.env[stubIdpConfigKeys(`${rootId}-auth`).API_URL] = gw.apiUrl;
});
afterEach(() => {
	for (const key of ENV_KEYS) {
		if (prevEnv[key] === undefined) delete process.env[key];
		else process.env[key] = prevEnv[key];
	}
	_resetConfigCache();
	gw.uninstall();
	delete process.env[stubIdpConfigKeys(`${rootId}-auth`).API_URL];
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	rmSync('.bb-data', { recursive: true, force: true });
});

type Seen = { user: AuthenticatedUser; details: SignInDetails | undefined };

const RUNTIMES = {
	mock: (options: BuiltinAuthOptions) => new MockAuth({ id: rootId }, 'auth', options),
	aws: (options: BuiltinAuthOptions) => new AwsAuth({ id: rootId }, 'auth', options),
} as const;
const STUBS = { mock: mockStubIdp, aws: awsStubIdp } as const;

/** A block on `runtime` with one stub provider, `corp`, recording what `onSignIn` receives. */
function makeBlock(runtime: keyof typeof RUNTIMES, expose: boolean | undefined) {
	const seen: Seen[] = [];
	const corp = STUBS[runtime]({ users: [ALICE] });
	const auth = RUNTIMES[runtime]({
		store: 'builtin',
		providers: { corp: expose === undefined ? corp : { ...corp, exposeProviderTokens: expose } },
		onSignIn: async (user, _context, details) => {
			seen.push({ user, details });
		},
	});
	return { auth, seen };
}

const issuer = () => `${gw.base}/cdk-blocks/auth/idp/corp`;

/** Everything a browser saw: status, headers (cookies included) and body. */
async function dump(res: Response): Promise<string> {
	const headers: string[] = [];
	res.headers.forEach((v, k) => {
		headers.push(`${k}: ${v}`);
	});
	return `${res.status}\n${headers.join('\n')}\n${res.headers.getSetCookie().join('\n')}\n${await res.clone().text()}`;
}

/** A full browser sign-in: kickoff → the stub's picker → callback. Returns every response the browser received. */
async function browserSignIn(b: TestBrowser): Promise<string[]> {
	const seen: string[] = [];
	const start = await b.fetch(`${gw.base}/cdk-blocks/auth/signin/corp`);
	seen.push(await dump(start));
	assert.strictEqual(start.status, 302);
	const authorize = location(start, gw.base);
	const form = new URLSearchParams(new URL(authorize).searchParams);
	form.set('sub', ALICE.sub);
	const picked = await b.fetch(`${issuer()}/authorize`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: form.toString(),
	});
	assert.strictEqual(picked.status, 302);
	const landing = await b.fetch(location(picked, gw.base));
	seen.push(await dump(landing));
	assert.strictEqual(landing.status, 302, `the callback lands, got ${landing.status}: ${await landing.text()}`);
	return seen;
}

/** `getAuthState` on `auth`'s namespace for `b`'s cookies, called the way the RPC layer does. */
async function getAuthState(auth: { createApi(): unknown }, b: TestBrowser): Promise<unknown> {
	const api: unknown = auth.createApi();
	assert.ok(typeof api === 'function');
	const handler: unknown = Reflect.apply(api, undefined, [b.context(gw.base)]);
	assert.ok(typeof handler === 'object' && handler !== null);
	const get: unknown = Reflect.get(handler, 'getAuthState');
	assert.ok(typeof get === 'function');
	const state: unknown = await Reflect.apply(get, handler, []);
	assert.ok(typeof state === 'object' && state !== null && Reflect.get(state, 'state') === 'signedIn', 'signed in');
	return state;
}

for (const runtime of ['mock', 'aws'] as const) {
	describe(`exposeProviderTokens (${runtime})`, () => {
		test('opted out (the default): onSignIn gets no provider tokens', async () => {
			for (const expose of [undefined, false]) {
				clearRouteRegistry();
				rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
				const { seen } = makeBlock(runtime, expose);
				await browserSignIn(new TestBrowser());
				assert.strictEqual(seen.length, 1, 'onSignIn ran once');
				assert.strictEqual(seen[0].user.signInProvider, 'corp');
				assert.ok(seen[0].details, 'onSignIn always gets its details argument');
				assert.strictEqual(seen[0].details.providerTokens, undefined, `exposeProviderTokens: ${expose}`);
			}
		});

		test("opted in: onSignIn gets the token endpoint's refresh and access tokens", async () => {
			const { seen } = makeBlock(runtime, true);
			const before = Date.now();
			await browserSignIn(new TestBrowser());
			assert.strictEqual(seen.length, 1);
			const tokens = seen[0].details?.providerTokens;
			assert.ok(tokens, 'providerTokens is set');
			assert.ok(tokens.refreshToken && tokens.refreshToken.length > 0, 'a refresh token');
			assert.ok(tokens.accessToken && tokens.accessToken.length > 0, 'an access token');
			// The stub answers `expires_in: 3600` and no refresh-token lifetime.
			assert.ok(
				tokens.accessTokenExpiresAt !== undefined &&
					tokens.accessTokenExpiresAt >= before + 3_590_000 &&
					tokens.accessTokenExpiresAt <= Date.now() + 3_600_000,
				`accessTokenExpiresAt ≈ now + 1 h, got ${tokens.accessTokenExpiresAt}`,
			);
			assert.strictEqual(tokens.refreshTokenExpiresAt, undefined);
			assert.deepStrictEqual(Object.keys(tokens).sort(), ['accessToken', 'accessTokenExpiresAt', 'refreshToken']);

			// The refresh token is a live one: the provider accepts it.
			const refreshed = await fetch(`${issuer()}/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					client_id: 'stub-client-id',
					grant_type: 'refresh_token',
					refresh_token: tokens.refreshToken,
				}).toString(),
			});
			assert.strictEqual(refreshed.status, 200, await refreshed.clone().text());
		});

		test('opted in: serializing or logging the details object does not print the tokens', async () => {
			const { seen } = makeBlock(runtime, true);
			await browserSignIn(new TestBrowser());
			const details = seen[0].details;
			const tokens = details?.providerTokens;
			assert.ok(details && tokens?.refreshToken);
			assert.strictEqual(JSON.stringify(details), '{}');
			assert.ok(!Object.keys(details).includes('providerTokens'), 'providerTokens is not enumerable');
			const { inspect } = await import('node:util');
			assert.ok(!inspect(details).includes(tokens.refreshToken));
			assert.ok(!JSON.stringify(seen[0].user).includes(tokens.refreshToken), 'not on the user');
		});

		test('opted in: no provider token reaches the browser (callback, cookies, session read, auth state)', async () => {
			const { auth, seen } = makeBlock(runtime, true);
			const b = new TestBrowser();
			const wire = await browserSignIn(b);
			const tokens = seen[0].details?.providerTokens;
			assert.ok(tokens?.refreshToken && tokens.accessToken);

			const session = await b.fetch(`${gw.base}/cdk-blocks/auth/session`);
			assert.strictEqual(session.status, 200);
			wire.push(await dump(session));
			wire.push(JSON.stringify(await getAuthState(auth, b)));
			wire.push(b.cookieHeader());
			for (const seenByBrowser of wire) {
				assert.ok(!seenByBrowser.includes(tokens.refreshToken), `refresh token leaked:\n${seenByBrowser}`);
				assert.ok(!seenByBrowser.includes(tokens.accessToken), `access token leaked:\n${seenByBrowser}`);
			}
		});

		test('opted in: the /exchange answer carries no token without allowBearerAuth', async () => {
			const { seen } = makeBlock(runtime, true);
			const verifier = 'v'.repeat(64);
			const redirectUri = `${gw.base}/cdk-blocks/auth/callback`;
			const picked = await fetch(`${issuer()}/authorize`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					response_type: 'code',
					client_id: 'stub-client-id',
					redirect_uri: redirectUri,
					code_challenge: pkceChallenge(verifier),
					code_challenge_method: 'S256',
					state: 's',
					nonce: 'nonce-1',
					scope: 'openid email profile',
					sub: ALICE.sub,
				}).toString(),
				redirect: 'manual',
			});
			assert.strictEqual(picked.status, 302);
			const code = new URL(location(picked, gw.base)).searchParams.get('code') ?? '';
			const res = await fetch(`${gw.base}/cdk-blocks/auth/exchange`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					code,
					verifier,
					state: 's',
					nonce: 'nonce-1',
					provider: 'corp',
					callbackUrl: redirectUri,
				}),
			});
			const text = await dump(res);
			assert.strictEqual(res.status, 200, text);
			const tokens = seen[0]?.details?.providerTokens;
			assert.ok(tokens?.refreshToken && tokens.accessToken, 'onSignIn got the tokens on the exchange path too');
			assert.ok(!text.includes(tokens.refreshToken), text);
			assert.ok(!text.includes(tokens.accessToken), text);
		});
	});
}

describe('exposeProviderTokens option checks', () => {
	test('a boolean on each directly federated type; refused on a Cognito-federated entry', () => {
		const builtin = {
			store: 'builtin',
			providers: {
				okta: { type: 'oidc', issuer: 'https://idp.example.com', clientId: 'c', exposeProviderTokens: true },
				corp: { ...mockStubIdp(), exposeProviderTokens: true },
			},
		};
		assert.deepStrictEqual(findUnknownAuthOptions(builtin), []);
		assert.deepStrictEqual(findInvalidAuthOptions(builtin), []);
		const notBoolean = {
			store: 'builtin',
			providers: {
				okta: { type: 'oidc', issuer: 'https://idp.example.com', clientId: 'c', exposeProviderTokens: 'yes' },
			},
		};
		assert.deepStrictEqual(
			findInvalidAuthOptions(notBoolean).map((f) => f.path),
			['providers.okta.exposeProviderTokens'],
		);
		const cognito = {
			providers: {
				okta: {
					type: 'oidc',
					issuer: 'https://idp.example.com',
					clientId: 'c',
					clientSecret: { fullId: 's', get: async () => 's' },
					exposeProviderTokens: true,
				},
			},
		};
		assert.deepStrictEqual(
			findStoreConflicts(cognito).map((f) => f.path),
			['providers.okta.exposeProviderTokens'],
		);
	});
});
