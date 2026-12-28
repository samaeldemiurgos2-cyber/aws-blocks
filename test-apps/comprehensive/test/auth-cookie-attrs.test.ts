// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { testBaseUrl } from './api-url.js';
import type { api as apiType } from 'cdk-blocks';
import { provisionConfirmedUser } from './test-support.js';

/**
 * Session-cookie attribute convergence (D-007): `Auth` defaults to
 * `SameSite=Lax` and switches to `SameSite=None; Secure; Partitioned` under
 * `session: { crossDomain: true }`. Signs in against a default and a
 * crossDomain instance and asserts the emitted `Set-Cookie`. The sign-in RPCs
 * create no account: each test provisions its user first with
 * `provisionConfirmedUser` — locally by sign-up + the delivered code, on a
 * deployed stack through the secret-gated `testSupport.provisionUser`.
 *
 * `Secure` / `Partitioned` are conditioned on the request being plain-HTTP
 * localhost: the BB drops `Secure` for the `Lax` default and drops
 * `Partitioned` for the cross-domain recipe on loopback (CHIPS requires
 * HTTPS). This suite runs against local (HTTP localhost) AND sandbox /
 * production (HTTPS API Gateway), so the attribute expectations branch on
 * the resolved API origin rather than hardcoding the localhost case.
 */

const getBaseUrl = testBaseUrl;

/** Whether the resolved API origin is plain-HTTP loopback (the local dev case). */
function isHttpLocalhost(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Call an API method over raw JSON-RPC and return the response's
 * `Set-Cookie` headers. Bypasses the shared cookie jar, which strips them.
 */
async function rpcSetCookies(
  baseUrl: string,
  method: string,
  args: unknown[],
  extraHeaders: Record<string, string> = {},
): Promise<string[]> {
  const resp = await fetch(`${baseUrl}/cdk-blocks/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', method: `api.${method}`, params: args, id: 1 }),
  });
  const body = await resp.json();
  assert.ok(!body.error, `RPC ${method} failed: ${JSON.stringify(body.error)}`);
  return resp.headers.getSetCookie?.() ?? [];
}

function uniqueUser(): string {
  return `cookie-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** The session cookie name is `auth_${fullId}`; match the auth scope only. */
function sessionCookie(setCookies: string[], idFragment: string): string {
  const found = setCookies.find((c) => c.startsWith('auth_') && c.includes(idFragment));
  assert.ok(found, `Expected a session Set-Cookie containing "${idFragment}", got: ${setCookies.join(' | ')}`);
  return found!;
}

export function authCookieAttrsTests(getApi: () => typeof apiType) {
  describe('Auth cookie attributes (D-007)', () => {
    test('same-origin default → SameSite=Lax (Secure only off localhost), never Partitioned', async () => {
      const baseUrl = getBaseUrl();
      const localhost = isHttpLocalhost(baseUrl);
      const username = uniqueUser();
      await provisionConfirmedUser(getApi(), username, 'password123', 'auth-same-origin');
      const setCookies = await rpcSetCookies(baseUrl, 'authSameOriginSignInSetsCookie', [username, 'password123']);
      const cookie = sessionCookie(setCookies, 'auth-same-origin');

      assert.match(cookie, /SameSite=Lax/, 'default cookie should be SameSite=Lax');
      assert.ok(!/SameSite=None/.test(cookie), 'default cookie should not be SameSite=None');
      assert.match(cookie, /HttpOnly/, 'session cookie should be HttpOnly');
      assert.ok(!/Partitioned/i.test(cookie), 'same-origin cookie should never be Partitioned');
      if (localhost) {
        assert.ok(!/;\s*Secure/i.test(cookie), 'Lax cookie on plain-HTTP localhost should omit Secure');
      } else {
        assert.match(cookie, /;\s*Secure/i, 'Lax cookie over HTTPS should set Secure');
      }
    });

    test('crossDomain opt-in → SameSite=None; Secure (Partitioned only off localhost)', async () => {
      const baseUrl = getBaseUrl();
      const localhost = isHttpLocalhost(baseUrl);
      const username = uniqueUser();
      await provisionConfirmedUser(getApi(), username, 'password123', 'auth-cross-domain');
      const setCookies = await rpcSetCookies(baseUrl, 'authCrossDomainSignInSetsCookie', [username, 'password123']);
      const cookie = sessionCookie(setCookies, 'auth-cross-domain');

      assert.match(cookie, /SameSite=None/, 'crossDomain cookie should be SameSite=None');
      assert.match(cookie, /;\s*Secure/i, 'SameSite=None requires Secure');
      assert.match(cookie, /HttpOnly/, 'session cookie should be HttpOnly');
      if (localhost) {
        assert.ok(!/Partitioned/i.test(cookie), 'Partitioned is dropped on plain-HTTP localhost (CHIPS requires HTTPS)');
      } else {
        assert.match(cookie, /Partitioned/i, 'crossDomain cookie over HTTPS should set Partitioned');
      }
    });

    // `session.hostPrefix`: over HTTPS the session cookie is `__Host-auth_<fullId>`
    // (Secure, Path=/, no Domain), and only that name signs the caller in. In
    // local dev the cookie can't be Secure, so the block keeps the plain name.
    test('session.hostPrefix → __Host-auth_<fullId> over HTTPS, the plain name on localhost', async () => {
      const baseUrl = getBaseUrl();
      const localhost = isHttpLocalhost(baseUrl);
      const username = uniqueUser();
      await provisionConfirmedUser(getApi(), username, 'password123', 'auth-host-prefix');
      const setCookies = await rpcSetCookies(baseUrl, 'authHostPrefixSignInSetsCookie', [username, 'password123']);
      const cookie = setCookies.find((c) => /^(__Host-)?auth_[^=]*auth-host-prefix=/.test(c));
      assert.ok(cookie, `Expected the auth-host-prefix session cookie, got: ${setCookies.join(' | ')}`);
      const [pair] = cookie.split(';');
      const name = pair.slice(0, pair.indexOf('='));
      const attrs = cookie.split(';').map((a) => a.trim().toLowerCase());

      if (localhost) {
        assert.match(name, /^auth_/, 'local dev keeps the plain name (the cookie is not Secure)');
      } else {
        assert.match(name, /^__Host-auth_/, 'over HTTPS the cookie carries the __Host- prefix');
        assert.ok(attrs.includes('secure'), 'a __Host- cookie must be Secure');
        assert.ok(attrs.includes('path=/'), 'a __Host- cookie must be Path=/');
        assert.ok(!attrs.some((a) => a.startsWith('domain=')), 'a __Host- cookie must have no Domain');
      }

      // The cookie the block set signs the caller in...
      const whoAmI = (cookieHeader: string) =>
        fetch(`${baseUrl}/cdk-blocks/api`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'api.authHostPrefixWhoAmI', params: [], id: 1 }),
        }).then((r) => r.json());
      const signedIn = await whoAmI(pair);
      assert.strictEqual(signedIn.result?.username, username, JSON.stringify(signedIn));

      // ...and over HTTPS the same value under the plain name (what a sibling
      // subdomain can plant) does not.
      if (!localhost) {
        const planted = await whoAmI(`${name.replace(/^__Host-/, '')}=${pair.slice(name.length + 1)}`);
        assert.ok(planted.error, `a cookie under the plain name must not sign in: ${JSON.stringify(planted)}`);
      }
    });

    // On deployed compute, whether to relax the cookie comes from deploy config,
    // so a request claiming a localhost Origin must not strip Secure/Partitioned.
    test('deployed: a forged localhost Origin keeps Secure and Partitioned', async (t) => {
      const baseUrl = getBaseUrl();
      if (isHttpLocalhost(baseUrl)) {
        t.skip('only meaningful against deployed compute');
        return;
      }
      const forged = { Origin: 'http://localhost:3000' };
      const laxUser = uniqueUser();
      const crossUser = uniqueUser();
      await provisionConfirmedUser(getApi(), laxUser, 'password123', 'auth-same-origin');
      await provisionConfirmedUser(getApi(), crossUser, 'password123', 'auth-cross-domain');

      const lax = sessionCookie(
        await rpcSetCookies(baseUrl, 'authSameOriginSignInSetsCookie', [laxUser, 'password123'], forged),
        'auth-same-origin',
      );
      assert.match(lax, /SameSite=Lax/, 'default cookie should be SameSite=Lax');
      assert.match(lax, /;\s*Secure/i, 'a localhost Origin header must not drop Secure on deployed compute');

      const cross = sessionCookie(
        await rpcSetCookies(baseUrl, 'authCrossDomainSignInSetsCookie', [crossUser, 'password123'], forged),
        'auth-cross-domain',
      );
      assert.match(cross, /SameSite=None/, 'crossDomain cookie should be SameSite=None');
      assert.match(cross, /;\s*Secure/i, 'SameSite=None requires Secure');
      assert.match(cross, /Partitioned/i, 'a localhost Origin header must not drop Partitioned on deployed compute');
    });
  });
}
