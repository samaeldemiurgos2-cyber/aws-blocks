// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * AWS runtime — the stub IdP on a **sandbox deployment**, offline. `AuthOIDC`
 * serves its stub from a sandbox's deployed Lambda (that is how the
 * comprehensive app's OIDC e2e runs in a sandbox); `Auth` does too, and, like
 * `AuthOIDC`, on no other deployment. Proves, against an in-process API Gateway
 * stage (`test-support/gateway.ts`, HTTPS, stage prefix and all):
 *
 * - unless `getDeploymentType()` is `'sandbox'` (local, production, or a
 *   deployed config that predates `BLOCKS_DEPLOYMENT_TYPE`) nothing is mounted
 *   and sign-in is the actionable `501`;
 * - on a sandbox, discovery, JWKS, authorize (the picker), token and userinfo are
 *   served, the issuer is the HTTPS gateway URL the CDK layer registers, and
 *   the HTTPS-only direct engine signs a user in through it;
 * - **two Lambda instances** built from the same configuration (same session
 *   secret, no shared memory) interoperate: tokens one mints verify on the
 *   other, a code one issues redeems at the other, a refresh token one issues
 *   refreshes at the other, and a sign-in started on one completes on the other;
 * - a fresh instance validates a refresh token from the token alone: it refuses
 *   an altered, foreign-key, other-client or expired one, and a code presented
 *   as one; rotation and revocation hold on the instance that saw them (only
 *   there, as documented); and a refresh keeps the scope the user granted.
 */

import assert from 'node:assert';
import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import {
	_resetConfigCache,
	ApiError,
	clearRouteRegistry,
	getRegisteredRoutes,
	preloadConfig,
} from '@aws-cdk-blocks/core';
import { S3Client } from '@aws-sdk/client-s3';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { stubIdpConfigKeys } from './cdk/contract.js';
import { pkceChallenge } from './engines/federation-direct.js';
import { Auth, AuthErrors, stubIdp } from './index.aws.js';
import { type FakeGateway, installFakeGateway } from './test-support/gateway.js';
import { location, TestBrowser } from './test-support/route-server.js';
import type { StubUser } from './types.js';

const ALICE: StubUser = { sub: 'u-1', email: 'alice@example.com', name: 'Alice', extra: { groups: ['admin'] } };
const BOB: StubUser = { sub: 'u-2', email: 'bob@example.com', name: 'Bob' };

let gw: FakeGateway;
let n = 0;
let rootId = '';

const ENV_KEYS = ['BLOCKS_DEPLOYMENT_TYPE', 'BLOCKS_CONFIG_BUCKET', 'BLOCKS_CONFIG_KEY'] as const;
const prevEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

beforeEach(() => {
	for (const key of ENV_KEYS) prevEnv[key] = process.env[key];
	// Outside deployed compute, `getDeploymentType()` reads this variable (as the
	// synth process sees what `BlocksStack.create` set): a sandbox by default here.
	process.env.BLOCKS_DEPLOYMENT_TYPE = 'sandbox';
	clearRouteRegistry();
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	rmSync('.bb-data', { recursive: true, force: true });
	gw = installFakeGateway();
	rootId = `stubaws${process.pid}x${++n}`;
	// What the CDK layer registers (`registerConfig`) for an opted-in stub.
	process.env[stubIdpConfigKeys(`${rootId}-auth`).API_URL] = gw.apiUrl;
});
afterEach(() => {
	for (const key of ENV_KEYS) {
		if (prevEnv[key] === undefined) delete process.env[key];
		else process.env[key] = prevEnv[key];
	}
	mock.restoreAll();
	_resetConfigCache();
	gw.uninstall();
	delete process.env[stubIdpConfigKeys(`${rootId}-auth`).API_URL];
	rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
	rmSync('.bb-data', { recursive: true, force: true });
});

/** One "Lambda instance": a fresh `Auth` (fresh engines, caches and routes) over the same config and secret. */
function lambdaInstance() {
	clearRouteRegistry();
	return new Auth({ id: rootId }, 'auth', {
		store: 'builtin',
		providers: { corp: stubIdp({ users: [ALICE, BOB] }) },
		users: { groups: ['admin'] },
	});
}

const issuer = () => `${gw.base}/cdk-blocks/auth/idp/corp`;

/** Sign-in kickoff → the stub's authorize URL (and the browser now holds the pending cookie). */
async function kickoff(b: TestBrowser): Promise<string> {
	const start = await b.fetch(`${gw.base}/cdk-blocks/auth/signin/corp`);
	assert.strictEqual(start.status, 302, `the sign-in route redirects to the stub, got ${start.status}`);
	const authorize = location(start, gw.base);
	assert.ok(authorize.startsWith(`${issuer()}/authorize?`), authorize);
	return authorize;
}

/** Submit the picker for `sub`; returns the callback URL the stub redirects to. */
async function pick(b: TestBrowser, authorize: string, sub: string): Promise<string> {
	const form = new URLSearchParams(new URL(authorize).searchParams);
	form.set('sub', sub);
	const submitted = await b.fetch(`${issuer()}/authorize`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: form.toString(),
	});
	assert.strictEqual(submitted.status, 302);
	const callback = location(submitted, gw.base);
	assert.ok(callback.startsWith(`${gw.base}/cdk-blocks/auth/callback?code=`), callback);
	return callback;
}

/** A code for `sub` minted through the picker, plus what redeeming it needs. */
async function mintCode(sub: string, scope = 'openid email profile') {
	const verifier = 'v'.repeat(64);
	// The app's own callback on the gateway: the stub's only registered redirect URI.
	const redirectUri = `${gw.base}/cdk-blocks/auth/callback`;
	const params = new URLSearchParams({
		response_type: 'code',
		client_id: 'stub-client-id',
		redirect_uri: redirectUri,
		code_challenge: pkceChallenge(verifier),
		code_challenge_method: 'S256',
		state: 's',
		nonce: 'nonce-1',
		scope,
		sub,
	});
	const res = await fetch(`${issuer()}/authorize`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: params.toString(),
		redirect: 'manual',
	});
	assert.strictEqual(res.status, 302);
	const code = new URL(location(res, gw.base)).searchParams.get('code') ?? '';
	assert.ok(code);
	return { code, verifier, redirectUri };
}

async function token(form: Record<string, string>): Promise<Response> {
	return fetch(`${issuer()}/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ client_id: 'stub-client-id', ...form }).toString(),
	});
}

/**
 * Simulate deployed compute whose loaded config is `config`: set the config
 * bucket/key and load the config through core's S3 path, with the S3 GetObject
 * response stubbed (the test runner has no S3). Restored in `afterEach`.
 */
async function loadDeployedConfig(config: Record<string, string>): Promise<void> {
	process.env.BLOCKS_CONFIG_BUCKET = 'bucket';
	process.env.BLOCKS_CONFIG_KEY = 'key';
	_resetConfigCache();
	mock.method(S3Client.prototype, 'send', async () => ({
		Body: { transformToString: async () => JSON.stringify(config) },
	}));
	await preloadConfig();
}

/** No stub route is mounted, discovery is a 404, and sign-in is the actionable 501. */
async function assertStubNotServed(): Promise<void> {
	const auth = lambdaInstance();
	const idpRoutes = getRegisteredRoutes().filter((r) => r.path.startsWith('/cdk-blocks/auth/idp/'));
	assert.deepStrictEqual(idpRoutes, [], 'no stub IdP routes outside a sandbox deployment');
	const discovery = await fetch(`${issuer()}/.well-known/openid-configuration`);
	assert.strictEqual(discovery.status, 404);
	await assert.rejects(
		auth.getSignInUrl(new TestBrowser().context(gw.base), 'corp'),
		(e: unknown) =>
			e instanceof ApiError &&
			e.status === 501 &&
			e.name === AuthErrors.ProviderUnavailable &&
			/runs only in local development \(npm run dev\) and sandbox deployments/.test(e.message) &&
			/getDeploymentType\(\)/.test(e.message) &&
			/restart `npm run sandbox`/.test(e.message),
	);
}

describe('AWS runtime — stubIdp() outside a sandbox deployment', () => {
	test("'production' (BLOCKS_DEPLOYMENT_TYPE outside deployed compute): not served", async () => {
		process.env.BLOCKS_DEPLOYMENT_TYPE = 'production';
		await assertStubNotServed();
	});

	test("'local' (no deployment type, not deployed compute — e.g. client code generation): not served", async () => {
		delete process.env.BLOCKS_DEPLOYMENT_TYPE;
		await assertStubNotServed();
	});

	test("deployed compute whose loaded config says 'production': not served", async () => {
		await loadDeployedConfig({ BLOCKS_DEPLOYMENT_TYPE: 'production' });
		await assertStubNotServed();
	});

	test('deployed compute whose config predates BLOCKS_DEPLOYMENT_TYPE (a `cdk watch` hotswap): not served', async () => {
		await loadDeployedConfig({});
		await assertStubNotServed();
	});

	test("on deployed compute a BLOCKS_DEPLOYMENT_TYPE='sandbox' environment variable does not override the config", async () => {
		process.env.BLOCKS_DEPLOYMENT_TYPE = 'sandbox';
		await loadDeployedConfig({ BLOCKS_DEPLOYMENT_TYPE: 'production' });
		await assertStubNotServed();
	});

	test("deployed compute whose loaded config says 'sandbox': served", async () => {
		delete process.env.BLOCKS_DEPLOYMENT_TYPE;
		await loadDeployedConfig({ BLOCKS_DEPLOYMENT_TYPE: 'sandbox' });
		lambdaInstance();
		const discovery = await fetch(`${issuer()}/.well-known/openid-configuration`);
		assert.strictEqual(discovery.status, 200);
	});
});

describe('AWS runtime — stubIdp() on a sandbox deployment', () => {
	test('discovery, JWKS, authorize, token and userinfo are served; the issuer is the HTTPS gateway URL', async () => {
		lambdaInstance();
		const doc = await (await fetch(`${issuer()}/.well-known/openid-configuration`)).json();
		assert.strictEqual(doc.issuer, issuer());
		assert.strictEqual(doc.token_endpoint, `${issuer()}/token`);
		assert.ok(String(doc.issuer).startsWith('https://'), 'HTTPS, so the AWS direct engine accepts it');
		const jwks = await (await fetch(doc.jwks_uri)).json();
		assert.strictEqual(jwks.keys.length, 1);
		assert.strictEqual(jwks.keys[0].alg, 'ES256');
		assert.strictEqual(jwks.keys[0].d, undefined, 'the JWKS never carries the private key');

		// GET /authorize renders the picker, posting back to the stage-aware issuer.
		const b = new TestBrowser();
		const authorize = await kickoff(b);
		const picker = await b.fetch(authorize);
		assert.strictEqual(picker.status, 200);
		const html = await picker.text();
		assert.match(html, /Alice/);
		assert.ok(html.includes(`action="${issuer()}/authorize"`), 'the picker posts to the gateway stage');

		const { code, verifier, redirectUri } = await mintCode('u-2');
		const res = await token({
			grant_type: 'authorization_code',
			code,
			redirect_uri: redirectUri,
			code_verifier: verifier,
		});
		assert.strictEqual(res.status, 200);
		const tokens = await res.json();
		const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
			issuer: issuer(),
			audience: 'stub-client-id',
		});
		assert.strictEqual(payload.sub, 'u-2');
		assert.strictEqual(payload.nonce, 'nonce-1');

		const userinfo = await fetch(`${issuer()}/userinfo`, {
			headers: { authorization: `Bearer ${tokens.access_token}` },
		});
		assert.strictEqual(userinfo.status, 200);
		assert.deepStrictEqual(await userinfo.json(), {
			sub: 'u-2',
			email: 'bob@example.com',
			email_verified: true,
			name: 'Bob',
		});
	});

	test('the HTTPS-only direct engine signs a user in through it (picker → callback → session → requireRole)', async () => {
		const auth = lambdaInstance();
		const b = new TestBrowser();
		const callback = await pick(b, await kickoff(b), 'u-1');
		const landing = await b.fetch(callback);
		assert.strictEqual(
			landing.status,
			302,
			`the callback lands, got ${landing.status}: ${await landing.clone().text()}`,
		);
		const user = await auth.requireRole(b.context(gw.base), 'admin');
		assert.strictEqual(user.userId, `${issuer()}:u-1`, 'userId is <iss>:<sub>, with the gateway issuer');
		assert.strictEqual(user.signInProvider, 'corp');
		assert.strictEqual(user.attributes.email, 'alice@example.com');
	});

	test('two Lambda instances with the same secret interoperate (keys, codes, refresh tokens, a split sign-in)', async () => {
		// Instance A mints.
		lambdaInstance();
		const jwksA = await (await fetch(`${issuer()}/jwks.json`)).json();
		const fromA = await mintCode('u-1');
		const second = await mintCode('u-2');
		const tokensA = await (
			await token({
				grant_type: 'authorization_code',
				code: fromA.code,
				redirect_uri: fromA.redirectUri,
				code_verifier: fromA.verifier,
			})
		).json();
		const b = new TestBrowser();
		const callback = await pick(b, await kickoff(b), 'u-1');

		// Instance B: a cold start — nothing in memory from A, same session secret.
		const authB = lambdaInstance();
		const jwksB = await (await fetch(`${issuer()}/jwks.json`)).json();
		assert.deepStrictEqual(jwksB, jwksA, 'every instance publishes the same key');
		const { payload } = await jwtVerify(tokensA.id_token, createLocalJWKSet(jwksB), {
			issuer: issuer(),
			audience: 'stub-client-id',
		});
		assert.strictEqual(payload.sub, 'u-1', "A's ID token verifies against B's JWKS");

		const userinfo = await fetch(`${issuer()}/userinfo`, {
			headers: { authorization: `Bearer ${tokensA.access_token}` },
		});
		assert.strictEqual(userinfo.status, 200, "B's userinfo accepts A's access token");

		const redeemed = await token({
			grant_type: 'authorization_code',
			code: second.code,
			redirect_uri: second.redirectUri,
			code_verifier: second.verifier,
		});
		assert.strictEqual(redeemed.status, 200, "a code A issued redeems at B's /token");

		const refreshed = await token({ grant_type: 'refresh_token', refresh_token: tokensA.refresh_token });
		assert.strictEqual(refreshed.status, 200, 'a refresh token A issued refreshes at B');
		const rotated = await token({ grant_type: 'refresh_token', refresh_token: tokensA.refresh_token });
		assert.strictEqual(rotated.status, 400, 'and is spent on the instance that rotated it');

		// The sign-in A started (pending cookie, authorize) completes on B.
		const landing = await b.fetch(callback);
		assert.strictEqual(landing.status, 302, `B completes A's sign-in, got ${landing.status}`);
		const user = await authB.requireAuth(b.context(gw.base));
		assert.strictEqual(user.userId, `${issuer()}:u-1`);
	});

	test('a fresh instance validates a refresh token on its own: altered, foreign-key, other-client and expired ones are refused', async (t) => {
		// Instance A issues the token.
		lambdaInstance();
		const { code, verifier, redirectUri } = await mintCode('u-2');
		const issued = await (
			await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
		).json();
		const refreshToken: string = issued.refresh_token;
		const dot = refreshToken.lastIndexOf('.');
		const body = refreshToken.slice(0, dot);
		const mac = refreshToken.slice(dot + 1);
		const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
		assert.strictEqual(claims.clientId, 'stub-client-id', 'the token carries the client it was issued to');
		assert.strictEqual(claims.user.sub, 'u-2', 'and the user');
		const ttl = claims.exp - Math.floor(Date.now() / 1000);
		assert.ok(Math.abs(ttl - 30 * 24 * 3600) < 60, `and a 30-day expiry, got ${ttl}s`);

		// Instance B: a cold start, nothing in memory from A.
		lambdaInstance();
		const refused = async (form: Record<string, string>, status: number, error: string, why: string) => {
			const res = await token(form);
			assert.strictEqual(res.status, status, why);
			assert.strictEqual((await res.json()).error, error, why);
		};

		// The payload changed (another user), the MAC kept.
		claims.user = { sub: 'root', email: 'root@example.com', name: 'Root', extra: { groups: ['admin'] } };
		const altered = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${mac}`;
		await refused({ grant_type: 'refresh_token', refresh_token: altered }, 400, 'invalid_grant', 'altered payload');
		// The MAC changed.
		const flipped = `${body}.${mac.startsWith('A') ? 'B' : 'A'}${mac.slice(1)}`;
		await refused({ grant_type: 'refresh_token', refresh_token: flipped }, 400, 'invalid_grant', 'altered MAC');
		// A well-formed token signed with a key that is not this deployment's.
		const foreignMac = createHmac('sha256', randomBytes(32)).update(body).digest('base64url');
		await refused(
			{ grant_type: 'refresh_token', refresh_token: `${body}.${foreignMac}` },
			400,
			'invalid_grant',
			'sealed with another key',
		);
		// An authorization code is no refresh token (another key and another shape).
		const second = await mintCode('u-1');
		await refused(
			{ grant_type: 'refresh_token', refresh_token: second.code },
			400,
			'invalid_grant',
			'a code presented as a refresh token',
		);
		// The genuine token, presented by another client.
		await refused(
			{ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: 'other-client' },
			401,
			'invalid_client',
			'another client',
		);
		// The genuine token after its 30 days.
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 24 * 3600 * 1000 });
		await refused({ grant_type: 'refresh_token', refresh_token: refreshToken }, 400, 'invalid_grant', 'expired');
		t.mock.timers.reset();

		// None of those spent it: the genuine token still refreshes at B, rotates, and the new one works too.
		const refreshed = await token({ grant_type: 'refresh_token', refresh_token: refreshToken });
		assert.strictEqual(refreshed.status, 200, 'the genuine token refreshes at a fresh instance');
		const next: string = (await refreshed.json()).refresh_token;
		assert.notStrictEqual(next, refreshToken, 'a new refresh token on every refresh');
		await refused(
			{ grant_type: 'refresh_token', refresh_token: refreshToken },
			400,
			'invalid_grant',
			'the rotated token is spent on the instance that rotated it',
		);
		const again = await token({ grant_type: 'refresh_token', refresh_token: next });
		assert.strictEqual(again.status, 200, 'the rotated-in token refreshes');

		// A known limitation, pinned so that changing it updates DESIGN.md too: rotation is
		// remembered per instance, so an instance that has not seen the old token spent
		// still refreshes it. Shared rotation state would turn this into a 400.
		lambdaInstance();
		const replayed = await token({ grant_type: 'refresh_token', refresh_token: refreshToken });
		assert.strictEqual(replayed.status, 200, 'a third instance has not seen the rotation');

		// Revoked (RFC 7009) on this instance: refused here afterwards.
		const latest: string = (await again.json()).refresh_token;
		const revoked = await fetch(`${issuer()}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: latest }).toString(),
		});
		assert.strictEqual(revoked.status, 200);
		await refused({ grant_type: 'refresh_token', refresh_token: latest }, 400, 'invalid_grant', 'revoked');
	});

	test('/authorize accepts only the registered client and redirect URI: anything else is a 400, never a redirect', async () => {
		lambdaInstance();
		const query = (overrides: Record<string, string>) =>
			new URLSearchParams({
				response_type: 'code',
				client_id: 'stub-client-id',
				redirect_uri: `${gw.base}/cdk-blocks/auth/callback`,
				code_challenge: pkceChallenge('v'.repeat(64)),
				code_challenge_method: 'S256',
				state: 's',
				sub: 'u-1',
				...overrides,
			});
		const refused: Record<string, string>[] = [
			{ client_id: 'anything' },
			{ redirect_uri: 'https://evil.example/land' },
			{ redirect_uri: `${gw.base}/cdk-blocks/auth/callback/x` },
			// The gateway origin without its stage is not where the app's callback lives.
			{ redirect_uri: `${new URL(gw.base).origin}/cdk-blocks/auth/callback` },
		];
		for (const overrides of refused) {
			const what = JSON.stringify(overrides);
			const get = await fetch(`${issuer()}/authorize?${query(overrides)}`, { redirect: 'manual' });
			assert.strictEqual(get.status, 400, what);
			assert.strictEqual(get.headers.get('location'), null, what);
			const post = await fetch(`${issuer()}/authorize`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: query(overrides).toString(),
				redirect: 'manual',
			});
			assert.strictEqual(post.status, 400, what);
			assert.strictEqual(post.headers.get('location'), null, what);
		}
	});

	test('behind Hosting (BLOCKS_PUBLIC_ORIGIN) both front doors are registered: the public origin and the gateway', async () => {
		const publicOrigin = 'https://app.example.com';
		process.env.BLOCKS_PUBLIC_ORIGIN = publicOrigin;
		try {
			lambdaInstance();
			const b = new TestBrowser();
			// The direct engine sends the public-origin callback (`computeCallbackUrl`).
			const authorize = await kickoff(b);
			assert.strictEqual(
				new URL(authorize).searchParams.get('redirect_uri'),
				`${publicOrigin}/cdk-blocks/auth/callback`,
			);
			// A native SDK pointed at the gateway sends the gateway callback.
			for (const redirectUri of [
				`${publicOrigin}/cdk-blocks/auth/callback`,
				`${gw.base}/cdk-blocks/auth/callback`,
			]) {
				const form = new URLSearchParams(new URL(authorize).searchParams);
				form.set('redirect_uri', redirectUri);
				form.set('sub', 'u-1');
				const res = await fetch(`${issuer()}/authorize`, {
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded' },
					body: form.toString(),
					redirect: 'manual',
				});
				assert.strictEqual(res.status, 302, redirectUri);
				assert.ok(location(res, gw.base).startsWith(`${redirectUri}?code=`), redirectUri);
			}
		} finally {
			delete process.env.BLOCKS_PUBLIC_ORIGIN;
		}
	});

	test('a refresh keeps the scope the user granted, on any instance (RFC 6749 §6)', async () => {
		lambdaInstance();
		const { code, verifier, redirectUri } = await mintCode('u-1', 'openid email');
		const issued = await (
			await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
		).json();
		assert.strictEqual(issued.scope, 'openid email');
		lambdaInstance();
		const refreshed = await (
			await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token })
		).json();
		assert.strictEqual(refreshed.scope, 'openid email', 'the refresh grants no scope the user did not grant');
		const again = await (await token({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token })).json();
		assert.strictEqual(again.scope, 'openid email', 'and the rotated-in token carries it on');
	});

	test("a forged code (signed with any key but this deployment's secret) is refused", async () => {
		lambdaInstance();
		const { code, verifier, redirectUri } = await mintCode('u-2');
		const [body] = code.split('.');
		const claims = JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8'));
		claims.user = { sub: 'root', email: 'root@example.com', name: 'Root', extra: { groups: ['admin'] } };
		const tampered = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${code.split('.')[1]}`;
		const res = await token({
			grant_type: 'authorization_code',
			code: tampered,
			redirect_uri: redirectUri,
			code_verifier: verifier,
		});
		assert.strictEqual(res.status, 400);
		assert.strictEqual((await res.json()).error, 'invalid_grant');
	});
});
