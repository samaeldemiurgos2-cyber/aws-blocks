// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `skewProtection.hostPrefix`: the build pin is written and read as
 * `__Host-dpl` (with `Secure`), and every place that names the pin takes the
 * name from `skew_cookie.ts`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildKvsEntries, generateKvsRouterRequestCode, generateKvsRouterResponseCode } from './kvs_router.js';
import { SKEW_COOKIE, SKEW_COOKIE_HOST, SKEW_COOKIE_NAMES } from './skew_cookie.js';
import type { DeployManifest } from '../manifest/types.js';

const manifest = {
  version: 1,
  compute: {},
  staticAssets: { directory: '/tmp/assets' },
  routes: [{ pattern: '/*', target: 'static' }],
  buildId: 'b1',
} as DeployManifest;

const kvs = (entries: Record<string, string>) => ({
  kvs: () => ({
    get: async (key: string) => {
      if (!(key in entries)) throw new Error('NoSuchKey');
      return entries[key];
    },
  }),
  selectRequestOriginById: () => {},
});

/** Run a generated CloudFront Function (repo-controlled source) against a KVS map. */
async function run(code: string, entries: Record<string, string>, event: Record<string, unknown>): Promise<any> {
  const body = code.replace(/^import cf from 'cloudfront';\n?/, '').replace(/^import crypto from 'crypto';\n?/m, '');
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const handler = new Function('cf', 'crypto', `${body}\nreturn handler;`)(kvs(entries), {});
  return handler(event);
}

const entriesFor = (skewHostPrefix?: boolean) =>
  buildKvsEntries({ manifest, buildId: 'newbuild', hasServer: false, hasImage: false, skewEnabled: true, skewHostPrefix });

const asset = (cookies: Record<string, { value: string }>) => ({
  request: { uri: '/assets/app-oldhash.js', method: 'GET', headers: { host: { value: 'x.test' } }, cookies, querystring: {} },
});

void describe('skew cookie names', () => {
  void it('names the prefixed pin after the plain one', () => {
    assert.equal(SKEW_COOKIE_HOST, `__Host-${SKEW_COOKIE.replace(/^__/, '')}`);
    assert.deepEqual([...SKEW_COOKIE_NAMES], [SKEW_COOKIE, SKEW_COOKIE_HOST]);
  });
});

void describe('router with skewProtection.hostPrefix', () => {
  void it('KVS meta carries the prefix flag only when it is on', () => {
    assert.equal(JSON.parse(entriesFor(true).meta).skh, 1);
    assert.ok(!('skh' in JSON.parse(entriesFor(false).meta)), 'default meta is unchanged');
  });

  void it('pins an asset to the __Host-dpl build, and ignores a __dpl planted from a sibling', async () => {
    const code = generateKvsRouterRequestCode();
    const pinned = await run(code, entriesFor(true), asset({ [SKEW_COOKIE_HOST]: { value: 'oldbuild-1' } }));
    assert.match(pinned.uri, /^\/builds\/oldbuild-1\//);
    const planted = await run(code, entriesFor(true), asset({ [SKEW_COOKIE]: { value: 'oldbuild-1' } }));
    assert.match(planted.uri, /^\/builds\/newbuild\//);
  });

  void it('without the prefix it reads __dpl, and ignores __Host-dpl', async () => {
    const code = generateKvsRouterRequestCode();
    const pinned = await run(code, entriesFor(false), asset({ [SKEW_COOKIE]: { value: 'oldbuild-1' } }));
    assert.match(pinned.uri, /^\/builds\/oldbuild-1\//);
    const other = await run(code, entriesFor(false), asset({ [SKEW_COOKIE_HOST]: { value: 'oldbuild-1' } }));
    assert.match(other.uri, /^\/builds\/newbuild\//);
  });

  void it('stamps __Host-dpl with Secure; Path=/ and no Domain on HTML', async () => {
    const out = await run(generateKvsRouterResponseCode(86400), entriesFor(true), {
      request: { uri: '/' },
      response: { statusCode: 200, headers: { 'content-type': { value: 'text/html' } }, cookies: {} },
    });
    assert.ok(!out.cookies[SKEW_COOKIE], 'no unprefixed pin');
    const pin = out.cookies[SKEW_COOKIE_HOST];
    assert.equal(pin.value, 'newbuild');
    const attrs = pin.attributes.split(';').map((a: string) => a.trim());
    assert.ok(attrs.includes('Secure') && attrs.includes('Path=/'), pin.attributes);
    assert.ok(!attrs.some((a: string) => /^domain=/i.test(a)), pin.attributes);
  });

  void it('the default response is unchanged: __dpl without Secure', async () => {
    const out = await run(generateKvsRouterResponseCode(86400), entriesFor(false), {
      request: { uri: '/' },
      response: { statusCode: 200, headers: { 'content-type': { value: 'text/html' } }, cookies: {} },
    });
    assert.equal(out.cookies[SKEW_COOKIE].attributes, 'Path=/; SameSite=Lax; Max-Age=86400');
  });

  void it('the response picks the name from the same KVS meta as the request, so a toggle is one write', async () => {
    // One function body for both settings: only the KVS meta (written with the
    // build) switches the name, so the two functions can't disagree mid-deploy.
    const code = generateKvsRouterResponseCode(86400);
    const html = {
      request: { uri: '/' },
      response: { statusCode: 200, headers: { 'content-type': { value: 'text/html' } }, cookies: {} },
    };
    const on = await run(code, entriesFor(true), structuredClone(html));
    assert.deepEqual(Object.keys(on.cookies), [SKEW_COOKIE_HOST]);
    assert.match(on.cookies[SKEW_COOKIE_HOST].attributes, /^Secure; /);
    const off = await run(code, entriesFor(false), structuredClone(html));
    assert.deepEqual(Object.keys(off.cookies), [SKEW_COOKIE]);
    assert.doesNotMatch(off.cookies[SKEW_COOKIE].attributes, /Secure/);
  });
});

void describe('one source for the pin name', () => {
  void it('no hosting source names the pin as a string literal outside skew_cookie.ts', () => {
    // dist/constructs → src/
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__golden__') walk(p);
        } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('skew_cookie.ts')) {
          const text = fs.readFileSync(p, 'utf-8');
          if (/['"]__(?:Host-)?dpl['"]/.test(text)) offenders.push(path.relative(src, p));
        }
      }
    };
    walk(src);
    assert.deepEqual(offenders, [], 'import the name from skew_cookie.ts');
  });
});
