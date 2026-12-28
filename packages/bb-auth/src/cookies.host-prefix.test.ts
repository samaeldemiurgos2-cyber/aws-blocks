// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `session.hostPrefix`: the `__Host-` name prefix on the session, auto-sign-in
 * and pending-sign-in cookies, and where it is dropped (no `Secure`).
 */

import assert from 'node:assert';
import { afterEach, describe, test } from 'node:test';
import {
	_resetHostPrefixWarnings,
	type CookieMode,
	clearAutoSignInCookie,
	clearPendingAuthCookie,
	clearSessionCookie,
	readAutoSignInCookie,
	readPendingAuthCookie,
	readSessionCookie,
	sessionCookieNameFor,
	setAutoSignInCookie,
	setPendingAuthCookie,
	setSessionCookie,
} from './cookies.js';
import { makeContext } from './test-helpers.js';

const ENV_KEYS = ['BLOCKS_DEPLOYMENT_TYPE', 'BLOCKS_PUBLIC_ORIGIN', 'BLOCKS_ALLOW_PLAIN_HTTP'] as const;
type Env = Partial<Record<(typeof ENV_KEYS)[number], string>>;

/** Run `fn` with exactly `env` set for the three variables the cookie code reads, then restore them. */
function withEnv<T>(env: Env, fn: () => T): T {
	const before = ENV_KEYS.map((k) => process.env[k]);
	for (const k of ENV_KEYS) {
		const v = env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		ENV_KEYS.forEach((k, i) => {
			if (before[i] === undefined) delete process.env[k];
			else process.env[k] = before[i];
		});
	}
}

/** Every `Set-Cookie` line the block can write (set and clear, all three cookies) for `mode`. */
function everyLine(mode: CookieMode): string[] {
	const set = makeContext(undefined, 'app.example.com');
	const clear = makeContext(undefined, 'app.example.com');
	setSessionCookie(set, 'app-auth', 'sid.sig', 100, mode);
	setAutoSignInCookie(set, 'app-auth', 'bridge', 60, mode);
	setPendingAuthCookie(set, 'app-auth', 'pending', 60, mode);
	clearSessionCookie(clear, 'app-auth', mode);
	clearAutoSignInCookie(clear, 'app-auth', mode);
	clearPendingAuthCookie(clear, 'app-auth', mode);
	return [...set.response.headers.getSetCookie(), ...clear.response.headers.getSetCookie()];
}

/** The browser's `__Host-` rules: the name prefix, `Secure`, `Path=/` and no `Domain`. */
function assertHostPrefixed(line: string): void {
	assert.match(line, /^__Host-(auth|autosignin|authpending)_app-auth=/, line);
	const attrs = line.split(';').map((a) => a.trim().toLowerCase());
	assert.ok(attrs.includes('secure'), `Secure: ${line}`);
	assert.ok(attrs.includes('path=/'), `Path=/: ${line}`);
	assert.ok(!attrs.some((a) => a.startsWith('domain=')), `no Domain: ${line}`);
}

const HTTPS_DEPLOYS: Env[] = [
	{ BLOCKS_DEPLOYMENT_TYPE: 'production' },
	{ BLOCKS_DEPLOYMENT_TYPE: 'production', BLOCKS_PUBLIC_ORIGIN: 'https://app.example.com' },
	{ BLOCKS_DEPLOYMENT_TYPE: 'sandbox', BLOCKS_PUBLIC_ORIGIN: 'https://app.example.com' },
];

afterEach(() => _resetHostPrefixWarnings());

describe('session.hostPrefix on an HTTPS deploy', () => {
	test('every cookie line, set and clear, same-origin and crossDomain, meets the __Host- rules', () => {
		for (const env of HTTPS_DEPLOYS) {
			for (const crossDomain of [false, true]) {
				const lines = withEnv(env, () => everyLine({ crossDomain, hostPrefix: true }));
				assert.strictEqual(lines.length, 6, JSON.stringify(env));
				for (const line of lines) assertHostPrefixed(line);
			}
		}
	});

	test('reads only the prefixed name: a cookie planted under the plain name is ignored', () => {
		const mode: CookieMode = { crossDomain: false, hostPrefix: true };
		withEnv({ BLOCKS_DEPLOYMENT_TYPE: 'production' }, () => {
			const planted = makeContext(
				'auth_app-auth=planted; autosignin_app-auth=planted; authpending_app-auth=planted',
			);
			assert.strictEqual(readSessionCookie(planted, 'app-auth', mode), null);
			assert.strictEqual(readAutoSignInCookie(planted, 'app-auth', mode), null);
			assert.strictEqual(readPendingAuthCookie(planted, 'app-auth', mode), null);

			const both = makeContext('auth_app-auth=planted; __Host-auth_app-auth=real');
			assert.strictEqual(readSessionCookie(both, 'app-auth', mode), 'real');
		});
	});

	test('the name the descriptor reports is the name the cookie is written under', () => {
		const mode: CookieMode = { crossDomain: false, hostPrefix: true };
		withEnv({ BLOCKS_DEPLOYMENT_TYPE: 'production' }, () => {
			const ctx = makeContext();
			setSessionCookie(ctx, 'app-auth', 'sid.sig', 100, mode);
			const name = sessionCookieNameFor('app-auth', mode);
			assert.strictEqual(name, '__Host-auth_app-auth');
			assert.ok(ctx.response.headers.getSetCookie()[0]?.startsWith(`${name}=`));
		});
	});

	test('a crossDomain cookie keeps the prefix behind a plain-HTTP page door: it lives on the HTTPS API origin', () => {
		const lines = withEnv(
			{ BLOCKS_DEPLOYMENT_TYPE: 'sandbox', BLOCKS_PUBLIC_ORIGIN: 'http://alb.example.com' },
			() => everyLine({ crossDomain: true, hostPrefix: true }),
		);
		for (const line of lines) assertHostPrefixed(line);
	});
});

describe('session.hostPrefix where the cookie cannot be Secure: plain names and one warning', () => {
	const cases: { label: string; env: Env }[] = [
		{ label: 'local dev', env: {} },
		{
			label: 'sandbox plain-HTTP door',
			env: { BLOCKS_DEPLOYMENT_TYPE: 'sandbox', BLOCKS_PUBLIC_ORIGIN: 'http://alb.example.com' },
		},
		{
			label: 'allowPlainHttp door',
			env: {
				BLOCKS_DEPLOYMENT_TYPE: 'production',
				BLOCKS_PUBLIC_ORIGIN: 'http://alb.example.com',
				BLOCKS_ALLOW_PLAIN_HTTP: 'true',
			},
		},
	];
	for (const { label, env } of cases) {
		test(label, (t) => {
			const warn = t.mock.method(console, 'warn', () => {});
			const mode: CookieMode = { crossDomain: false, hostPrefix: true };
			const lines = withEnv(env, () => [...everyLine(mode), ...everyLine(mode)]);
			for (const line of lines) assert.match(line, /^(auth|autosignin|authpending)_app-auth=/, line);
			assert.strictEqual(
				withEnv(env, () => sessionCookieNameFor('app-auth', mode)),
				'auth_app-auth',
			);
			assert.strictEqual(
				withEnv(env, () => readSessionCookie(makeContext('auth_app-auth=v'), 'app-auth', mode)),
				'v',
			);
			assert.strictEqual(warn.mock.callCount(), 1, 'warns once per block, not per cookie');
			assert.match(String(warn.mock.calls[0]?.arguments[0]), /hostPrefix.*__Host-/s);
		});
	}
});

describe('session.hostPrefix off (the default)', () => {
	test('names are unchanged and nothing warns', (t) => {
		const warn = t.mock.method(console, 'warn', () => {});
		for (const env of [...HTTPS_DEPLOYS, {}]) {
			for (const line of withEnv(env, () => everyLine({ crossDomain: false, hostPrefix: false }))) {
				assert.match(line, /^(auth|autosignin|authpending)_app-auth=/, line);
			}
		}
		assert.strictEqual(warn.mock.callCount(), 0);
	});
});
