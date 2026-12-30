// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Astro adapter internals — focused on the image-service / sharp-bundling
// logic added for issue #3 (`/_image` → `content-type: image/null` on the
// noop passthrough service).

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createRequire } from 'node:module';
import semver from 'semver';
import { spawn } from './spawn.js';
import { withBuildProfile } from './shared/build_profile.js';
import type { HostingError } from '../hosting_error.js';
import {
  astroAdapter,
  astroUsesSharpService,
  installSharpForAstroSsr,
  patchAstroRemoteImageRedirects,
  ASTRO_REDIRECT_PATCH_MARKER,
  ensureSsrBuildOutput,
  liftAstroRedirects,
  translateAstroRedirect,
} from './astro.js';
import { globToProxyPath } from '../constructs/apigw_routes.js';

void describe('astroUsesSharpService — decide whether to ship sharp (issue #3)', () => {
  it('returns true when no image.service is configured (Astro default = sharp)', () => {
    assert.equal(astroUsesSharpService({}), true);
    assert.equal(astroUsesSharpService({ image: {} }), true);
    assert.equal(astroUsesSharpService({ image: { domains: ['x.com'] } }), true);
  });

  it('returns true when the sharp service is explicitly configured', () => {
    assert.equal(
      astroUsesSharpService({
        image: { service: { entrypoint: 'astro/assets/services/sharp' } },
      }),
      true,
    );
  });

  it('returns FALSE for the noop passthrough service (opted out)', () => {
    assert.equal(
      astroUsesSharpService({
        image: { service: { entrypoint: 'astro/assets/services/noop' } },
      }),
      false,
    );
  });

  it('returns FALSE for a custom (non-sharp) service', () => {
    assert.equal(
      astroUsesSharpService({
        image: { service: { entrypoint: './my/custom-image-service' } },
      }),
      false,
    );
  });
});

void describe('installSharpForAstroSsr — idempotency + guard', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-sharp-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Lay down what a real install leaves behind: sharp's package.json plus the
  // `@img/sharp-linux-x64` prebuilt marker package.
  const seedSharp = (version: string): void => {
    const sharpDir = path.join(tmp, 'node_modules', 'sharp');
    fs.mkdirSync(sharpDir, { recursive: true });
    fs.writeFileSync(path.join(sharpDir, 'package.json'), JSON.stringify({ name: 'sharp', version }));
    const marker = path.join(tmp, 'node_modules', '@img', 'sharp-linux-x64');
    fs.mkdirSync(marker, { recursive: true });
    fs.writeFileSync(path.join(marker, 'package.json'), JSON.stringify({ name: '@img/sharp-linux-x64', version }));
  };

  it('is a no-op when a patched linux-x64 sharp is already present (no npm install)', () => {
    // Pre-seed the marker package so the installer short-circuits BEFORE it
    // would shell out to npm — proves idempotency without network/npm.
    seedSharp('0.35.5');
    // Must not throw and must not have created a package.json (short-circuit
    // returns before writing one).
    assert.doesNotThrow(() => installSharpForAstroSsr(tmp));
    assert.equal(
      fs.existsSync(path.join(tmp, 'package.json')),
      false,
      'short-circuit must happen before any package.json is written',
    );
  });

  // GHSA-wq5f-xc86-pv6w: every sharp below 0.35.5 bundles a librsvg with a
  // use-after-free that can lead to RCE on glibc Linux (the Lambda runtime).
  it('installs a sharp range that excludes every vulnerable version', () => {
    const installs: (readonly string[])[] = [];
    mock.method(spawn, 'sync', (_bin: string, args: readonly string[]) => {
      installs.push(args);
    });
    try {
      installSharpForAstroSsr(tmp);
    } finally {
      mock.restoreAll();
    }
    assert.strictEqual(installs.length, 1);
    const spec = installs[0].find((a) => a.startsWith('sharp@'));
    assert.ok(spec, 'npm install must name sharp explicitly');
    const range = spec.slice('sharp@'.length);
    assert.ok(semver.subset(range, '>=0.35.5'), `sharp range ${range} admits versions below 0.35.5`);
  });

  it('reinstalls when the bundle already holds a vulnerable linux-x64 sharp', () => {
    seedSharp('0.34.5');
    let installs = 0;
    mock.method(spawn, 'sync', () => {
      installs++;
    });
    try {
      installSharpForAstroSsr(tmp);
    } finally {
      mock.restoreAll();
    }
    assert.strictEqual(installs, 1, 'a bundled sharp 0.34.5 must not satisfy the idempotency check');
  });

  it('throws AstroSharpInstallError when npm install exits non-zero (fails loudly, not silently)', () => {
    // Shadow `npm` with a fake that always exits 1, mimicking a registry
    // timeout / resolution conflict WITHOUT touching the network. The local
    // spawn.sync wrapper turns that non-zero exit into a throw, which the
    // installer wraps in HostingError('AstroSharpInstallError'). Regression
    // guard for the "silently swallowed failed install" concern (PR #177).
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npm-'));
    const npmShim = path.join(binDir, 'npm');
    fs.writeFileSync(npmShim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    try {
      assert.throws(
        () => installSharpForAstroSsr(tmp),
        /AstroSharpInstallError|exit(ed)? code 1/,
        'a failed npm install must throw, not proceed silently',
      );
      // The package.json created for the install is cleaned up on failure, so a
      // retry isn't fooled by a stale `hadPkgJson === true`.
      assert.equal(
        fs.existsSync(path.join(tmp, 'package.json')),
        false,
        'the just-written package.json must be removed on install failure',
      );
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});

// NOTE: these tests validate the patch's SHAPE LOGIC against a hand-written,
// friendly-named fixture chunk (readable identifiers like `isRemoteAllowed`).
// Real Vite/Rollup output may minify those to single letters, in which case
// the guard `if (!/isRemoteAllowed/.test(src)) continue` skips silently. Green
// here therefore does NOT prove the patch fires on a production bundle — that
// coverage comes from the integration deploy (the astro-ssr e2e image tests).
void describe('patchAstroRemoteImageRedirects — follow allowlisted redirects safely', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-redir-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // A minimal stand-in for the Astro assets chunk: imports isRemoteAllowed,
  // has the allowlist check + the manual-redirect fetch Astro core emits.
  const CHUNK = `import { i as isRemoteAllowed } from './remote.mjs';
async function loadRemoteImage(url, imageConfig) {
  const allowlistConfig = imageConfig ? { domains: imageConfig.domains ?? [], remotePatterns: imageConfig.remotePatterns ?? [] } : void 0;
  if (allowlistConfig && !isRemoteAllowed(url, allowlistConfig)) { throw new Error('not allowed'); }
  const response = await fetch(url, { redirect: "manual" });
  if (response.status >= 300 && response.status < 400) { throw new Error('3xx'); }
  return response;
}
export { loadRemoteImage };
`;

  const writeChunk = (contents: string): string => {
    const f = path.join(tmp, 'chunks', '_astro_assets_ABC.mjs');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, contents);
    return f;
  };

  void it('rewrites the manual-redirect fetch to the allowlist-aware helper + injects it', () => {
    const f = writeChunk(CHUNK);
    patchAstroRemoteImageRedirects(tmp);
    const out = fs.readFileSync(f, 'utf-8');
    assert.match(out, new RegExp(`async function ${ASTRO_REDIRECT_PATCH_MARKER}\\(`), 'helper injected');
    assert.match(out, new RegExp(`await ${ASTRO_REDIRECT_PATCH_MARKER}\\(url,`), 'fetch call rewritten');
    // The raw manual-redirect fetch call is gone.
    assert.doesNotMatch(out, /await fetch\(url, \{ redirect: "manual" \}\)/);
  });

  void it('is idempotent (marker guards a second run)', () => {
    const f = writeChunk(CHUNK);
    patchAstroRemoteImageRedirects(tmp);
    const once = fs.readFileSync(f, 'utf-8');
    patchAstroRemoteImageRedirects(tmp);
    const twice = fs.readFileSync(f, 'utf-8');
    assert.equal(once, twice);
  });

  void it('skips chunks that are not the remote-image chunk (no isRemoteAllowed)', () => {
    const f = writeChunk('export const x = await fetch(u, { redirect: "manual" });\n');
    patchAstroRemoteImageRedirects(tmp);
    const out = fs.readFileSync(f, 'utf-8');
    assert.doesNotMatch(out, new RegExp(ASTRO_REDIRECT_PATCH_MARKER));
  });

  void it('injected helper FOLLOWS an allowed redirect but STOPS at a disallowed one (SSRF-safe)', async () => {
    const f = writeChunk(CHUNK);
    patchAstroRemoteImageRedirects(tmp);
    const out = fs.readFileSync(f, 'utf-8');
    const m = out.match(
      new RegExp(`async function ${ASTRO_REDIRECT_PATCH_MARKER}\\([\\s\\S]*?\\n\\}`),
    );
    assert.ok(m, 'helper body present');

    // Harness: stub fetch to model picsum→fastly (allowed→allowed) and
    // picsum→evil (allowed→disallowed). isAllowed only permits picsum + fastly.
    const harness = `
      ${m[0]}
      const isAllowed = (u) => /(^|\\.)(picsum|fastly)\\.test$/.test(new URL(u).hostname);
      const fetchImpl = async (u) => {
        if (u === 'https://picsum.test/a') return { status: 302, headers: new Map([['location','https://fastly.test/final.jpg']]) };
        if (u === 'https://fastly.test/final.jpg') return { status: 200, headers: new Map() };
        if (u === 'https://picsum.test/evil') return { status: 302, headers: new Map([['location','https://evil.test/x']]) };
        return { status: 500, headers: new Map() };
      };
      globalThis.fetch = (u, opts) => fetchImpl(typeof u === 'string' ? u : u.toString());
      return (async () => {
        const okRes = await ${ASTRO_REDIRECT_PATCH_MARKER}('https://picsum.test/a', { domains: [] }, isAllowed);
        const badRes = await ${ASTRO_REDIRECT_PATCH_MARKER}('https://picsum.test/evil', { domains: [] }, isAllowed);
        return { okStatus: okRes.status, badStatus: badRes.status };
      })();
    `;
    // Map<...>.get(k) mirrors Headers.get(k); the helper uses .headers.get('location').
    // ASTRO_REDIRECT_HELPER is a source STRING injected into the Astro SSR
    // bundle at build time — it's never exported from astro.ts, so there's no
    // symbol to import. Evaluating its body via `new Function` is the only way
    // to exercise the actual injected code path without a full Astro build.
    const fn = new Function(harness.replace('.headers.get("location")', '.headers.get("location")'));
    const { okStatus, badStatus } = (await fn()) as { okStatus: number; badStatus: number };
    assert.equal(okStatus, 200, 'allowed redirect (picsum→fastly) is followed to the 200');
    assert.equal(badStatus, 302, 'disallowed redirect (picsum→evil) is NOT followed; returns the 3xx for Astro to reject');
  });
});

void describe('ensureSsrBuildOutput — empty dist/client is valid for pure SSR', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-ssr-out-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const scaffold = (opts: { entry: boolean; client: 'absent' | 'empty' | 'files' }) => {
    const distDir = path.join(tmp, 'dist');
    const serverDir = path.join(distDir, 'server');
    const clientDir = path.join(distDir, 'client');
    const serverEntry = path.join(serverDir, 'entry.mjs');
    if (opts.entry) {
      fs.mkdirSync(serverDir, { recursive: true });
      fs.writeFileSync(serverEntry, 'export const handler = () => {};');
    }
    if (opts.client === 'empty') fs.mkdirSync(clientDir, { recursive: true });
    if (opts.client === 'files') {
      fs.mkdirSync(clientDir, { recursive: true });
      fs.writeFileSync(path.join(clientDir, 'favicon.svg'), '<svg/>');
    }
    return { clientDir, serverDir, serverEntry };
  };

  it('does NOT throw when dist/client is empty (no static assets)', () => {
    const { clientDir, serverDir, serverEntry } = scaffold({ entry: true, client: 'empty' });
    assert.doesNotThrow(() => ensureSsrBuildOutput(clientDir, serverDir, serverEntry, 'server'));
    assert.equal(fs.existsSync(clientDir), true);
  });

  it('creates dist/client when it is absent, without throwing', () => {
    const { clientDir, serverDir, serverEntry } = scaffold({ entry: true, client: 'absent' });
    assert.equal(fs.existsSync(clientDir), false);
    assert.doesNotThrow(() => ensureSsrBuildOutput(clientDir, serverDir, serverEntry, 'server'));
    assert.equal(fs.existsSync(clientDir), true);
  });

  it('does NOT throw when dist/client has static assets', () => {
    const { clientDir, serverDir, serverEntry } = scaffold({ entry: true, client: 'files' });
    assert.doesNotThrow(() => ensureSsrBuildOutput(clientDir, serverDir, serverEntry, 'server'));
  });

  it('throws AstroBuildOutputMissingError when the server entry is missing', () => {
    const { clientDir, serverDir, serverEntry } = scaffold({ entry: false, client: 'empty' });
    assert.throws(
      () => ensureSsrBuildOutput(clientDir, serverDir, serverEntry, 'server'),
      /AstroBuildOutputMissingError|build output is missing or empty/,
    );
  });
});

// Adapter-level regression for the reported symptom: `astroAdapter` (not just
// the helper) threw AstroBuildOutputMissingError for a pure-SSR build whose
// dist/client is absent/empty. This drives the whole adapter (skipBuild) and
// asserts the manifest is still valid (SSR route + a real staticAssets.directory).
void describe('astroAdapter — pure-SSR build with empty dist/client (regression: #537)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-ssr-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('synthesizes without throwing and points staticAssets at the created client dir', () => {
    // Minimal scaffold for `skipBuild: true`: an installed Astro (version gate),
    // a server-output config, and dist/server/entry.mjs — with NO dist/client.
    fs.mkdirSync(path.join(tmp, 'node_modules', 'astro'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'node_modules', 'astro', 'package.json'),
      JSON.stringify({ name: 'astro', version: '5.0.0' }),
    );
    fs.writeFileSync(path.join(tmp, 'astro.config.mjs'), 'export default { output: "server" };\n');
    const serverDir = path.join(tmp, 'dist', 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'entry.mjs'), 'export const handler = () => {};');
    const clientDir = path.join(tmp, 'dist', 'client');
    assert.equal(fs.existsSync(clientDir), false, 'precondition: no dist/client');

    // Before the fix this threw AstroBuildOutputMissingError; a throw here fails
    // the test (the customer-observable symptom).
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });

    // The SSR catch-all route is present and the client dir is a real path that
    // the adapter materialized.
    assert.equal(manifest.staticAssets.directory, clientDir);
    assert.equal(fs.existsSync(clientDir), true, 'adapter materialized the absent client dir');
    assert.ok(
      Object.keys(manifest.compute).length > 0,
      'a pure-SSR manifest has a compute (SSR) target',
    );
  });
});

void describe('astroAdapter — remote image allowlist with no image function', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-allowlist-'));
    fs.mkdirSync(path.join(tmp, 'node_modules', 'astro'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'astro', 'package.json'), JSON.stringify({ name: 'astro', version: '5.0.0' }));
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      "export default { output: 'server', image: { domains: ['images.example.com'], remotePatterns: [{ protocol: 'https', hostname: '**.cdn.example.com' }] } };\n",
    );
    const serverDir = path.join(tmp, 'dist', 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'entry.mjs'), 'export const handler = () => {};');
    fs.mkdirSync(path.join(tmp, 'dist', 'client'), { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('records image.domains and remotePatterns hostnames under skipImageOptimization', () => {
    const manifest = withBuildProfile({ skipImageOptimization: true }, () => astroAdapter({ projectDir: tmp, skipBuild: true }));
    assert.deepStrictEqual(manifest.imageRemoteSources, {
      domains: ['images.example.com'],
      remotePatterns: [{ protocol: 'https', hostname: '**.cdn.example.com' }],
    });
  });

  it('records a remotePattern with no hostname as any host', () => {
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      "export default { output: 'server', image: { remotePatterns: [{ protocol: 'https' }] } };\n",
    );
    const manifest = withBuildProfile({ skipImageOptimization: true }, () => astroAdapter({ projectDir: tmp, skipBuild: true }));
    assert.deepStrictEqual(manifest.imageRemoteSources, { remotePatterns: [{ protocol: 'https', hostname: '**' }] });
  });

  it('records nothing for a build that keeps its image service', () => {
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });
    assert.strictEqual(manifest.imageRemoteSources, undefined);
  });
});

void describe('astroAdapter — app build environment', () => {
  let tmp: string;
  let savedNodeOptions: string | undefined;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-build-env-'));
    savedNodeOptions = process.env.NODE_OPTIONS;
    fs.mkdirSync(path.join(tmp, 'node_modules', 'astro'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'astro', 'package.json'), JSON.stringify({ name: 'astro', version: '5.0.0' }));
    fs.writeFileSync(path.join(tmp, 'astro.config.mjs'), "export default { output: 'static' };\n");
  });
  afterEach(() => {
    mock.restoreAll();
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs the app build without the cdk condition a synth sets in NODE_OPTIONS', () => {
    let buildEnv: NodeJS.ProcessEnv | undefined;
    mock.method(spawn, 'sync', (_bin: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      buildEnv = opts.env;
      fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<html></html>');
    });
    process.env.NODE_OPTIONS = '--conditions=cdk --max-old-space-size=4096';
    astroAdapter({ projectDir: tmp });
    assert.equal(buildEnv?.NODE_OPTIONS, '--max-old-space-size=4096');
    assert.equal(buildEnv?.PATH, process.env.PATH);
  });
});

// Astro's dynamic redirects (`'/blog/[...slug]': '/posts/[...slug]'`) must reach
// the doors as patterns they can express: the ALB rejects `[` in a path
// condition and an HTTP API rejects it in a route path, failing the deploy.
void describe('astroAdapter — dynamic redirects', () => {
  let tmp: string;
  const writeConfig = (redirects: Record<string, unknown>): void => {
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      `export default { output: 'server', redirects: ${JSON.stringify(redirects)} };\n`,
    );
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-redirects-'));
    fs.mkdirSync(path.join(tmp, 'node_modules', 'astro'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'astro', 'package.json'), JSON.stringify({ name: 'astro', version: '5.0.0' }));
    const serverDir = path.join(tmp, 'dist', 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'entry.mjs'), 'export const handler = () => {};');
    fs.mkdirSync(path.join(tmp, 'dist', 'client'), { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lifts a trailing rest param as the doors\' `/*` wildcard with the tail spliced', () => {
    writeConfig({ '/blog/[...slug]': '/posts/[...slug]', '/old': '/new' });
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });
    assert.deepStrictEqual(manifest.redirects, [
      { source: '/blog', destination: '/posts', statusCode: 301, dropQuery: true },
      { source: '/old', destination: '/new', statusCode: 301, dropQuery: true },
      { source: '/blog/*', destination: '/posts/*', statusCode: 301, dropQuery: true },
    ]);
  });

  it('drops the query on a configured redirect, as Astro does, and keeps it on a trailing-slash redirect', () => {
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      `export default { output: 'server', trailingSlash: 'always', redirects: { '/old': '/new' } };\n`,
    );
    const about = path.join(tmp, 'dist', 'client', 'about');
    fs.mkdirSync(about);
    fs.writeFileSync(path.join(about, 'index.html'), '<h1>about</h1>');
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });
    assert.deepStrictEqual(manifest.redirects, [
      { source: '/old', destination: '/new', statusCode: 301, dropQuery: true },
      { source: '/about', destination: '/about/', statusCode: 308 },
    ]);
  });

  it('gives every door only sources it can route (no `[` reaches an ALB condition or an HTTP API path)', () => {
    writeConfig({
      '/blog/[...slug]': { destination: '/posts/[...slug]', status: 308 },
      '/item/[id]': '/items/[id]',
      '/[lang]/legacy': '/legacy',
      '/docs/[...path]': 'https://example.org/docs',
    });
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });
    for (const r of manifest.redirects ?? []) {
      assert.match(r.source, /^\/[A-Za-z0-9._~/-]*\*?$/, `routable source: ${r.source}`);
      assert.doesNotMatch(globToProxyPath(r.source) ?? '', /[[\]]/);
    }
    assert.deepStrictEqual(manifest.redirects, [
      { source: '/blog', destination: '/posts', statusCode: 308, dropQuery: true },
      { source: '/docs', destination: 'https://example.org/docs', statusCode: 301, dropQuery: true },
      { source: '/blog/*', destination: '/posts/*', statusCode: 308, dropQuery: true },
      { source: '/docs/*', destination: 'https://example.org/docs', statusCode: 301, dropQuery: true },
    ]);
  });

  it('leaves a rest-param redirect to Astro when the app has pages under its prefix', () => {
    fs.mkdirSync(path.join(tmp, 'src', 'pages', 'blog'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'pages', 'blog', 'index.astro'), '---\n---\n');
    writeConfig({ '/blog/[...slug]': '/posts/[...slug]' });
    const manifest = astroAdapter({ projectDir: tmp, skipBuild: true });
    assert.strictEqual(manifest.redirects, undefined);
  });
});

void describe('translateAstroRedirect', () => {
  it('passes a static redirect through', () => {
    assert.deepStrictEqual(translateAstroRedirect('/a', '/b'), [{ source: '/a', destination: '/b' }]);
  });

  it('splices a trailing rest param and adds the bare prefix', () => {
    assert.deepStrictEqual(translateAstroRedirect('/a/b/[...rest]', '/c/[...rest]'), [
      { source: '/a/b/*', destination: '/c/*' },
      { source: '/a/b', destination: '/c' },
    ]);
    assert.deepStrictEqual(translateAstroRedirect('/a/[...rest]', '/[...rest]'), [
      { source: '/a/*', destination: '/*' },
      { source: '/a', destination: '/' },
    ]);
  });

  it('sends every match to a destination with no params', () => {
    assert.deepStrictEqual(translateAstroRedirect('/a/[...rest]', '/b'), [
      { source: '/a/*', destination: '/b' },
      { source: '/a', destination: '/b' },
    ]);
  });

  it('returns null for patterns the doors cannot express', () => {
    for (const [source, destination] of [
      ['/a/[id]', '/b/[id]'], // one segment only; `*` would also match `/a/x/y`
      ['/[lang]/a', '/a'], // param before the last segment
      ['/a/[id].html', '/b'], // param inside a segment
      ['/a/[x]/[...rest]', '/b/[...rest]'], // two params
      ['/a/[...rest]', '/b/[...other]'], // a different param
      ['/a/[...rest]', '/b/[...rest]/c'], // rest not in the last segment
      ['/a/[...rest]', 'https://example.org/[...rest]'], // Astro doesn't substitute absolute targets
      ['/a', '/b/[id]'], // nothing fills the destination param
    ]) {
      assert.strictEqual(translateAstroRedirect(source, destination), null, `${source} → ${destination}`);
    }
  });
});

void describe('liftAstroRedirects', () => {
  it('keeps exact sources (declared order) before wildcards, longest wildcard prefix first', () => {
    const lifted = liftAstroRedirects({
      redirects: {
        '/a/[...r]': '/x/[...r]',
        '/a/b/[...r]': '/y/[...r]',
        '/a/b/c': '/z',
      },
    });
    assert.deepStrictEqual(
      lifted.map((r) => r.source),
      ['/a', '/a/b', '/a/b/c', '/a/b/*', '/a/*'],
    );
  });

  it('leaves a root rest param to Astro (its prefix is empty, so no front-door wildcard)', () => {
    assert.strictEqual(translateAstroRedirect('/[...all]', '/new/[...all]'), null);
    assert.deepStrictEqual(liftAstroRedirects({ redirects: { '/[...all]': '/new/[...all]' } }), []);
  });

  it('leaves a rest param to Astro when a dynamic page sits on its path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-redirect-pages-'));
    try {
      fs.mkdirSync(path.join(dir, 'app', 'pages', '[lang]'), { recursive: true });
      const config = { srcDir: './app', redirects: { '/blog/[...s]': '/posts/[...s]' } };
      assert.deepStrictEqual(liftAstroRedirects(config, dir), []);
      fs.rmSync(path.join(dir, 'app', 'pages', '[lang]'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'app', 'pages', 'index.astro'), '');
      assert.deepStrictEqual(
        liftAstroRedirects(config, dir).map((r) => r.source),
        ['/blog', '/blog/*'],
      );
      fs.mkdirSync(path.join(dir, 'public', 'blog'), { recursive: true });
      assert.deepStrictEqual(liftAstroRedirects(config, dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Only `dist/` is uploaded for the server function, without the app's
// `node_modules`. An app that names `@astrojs/node` itself must therefore be
// built with its dependencies bundled, or the server exits at start with
// ERR_MODULE_NOT_FOUND on the first bare import.
void describe('astroAdapter — build of an app that configures its own adapter', () => {
  type VitePlugin = {
    name?: string;
    apply?: 'build' | 'serve';
    config?: () => { ssr?: { noExternal?: unknown } } | undefined;
    transform?: { handler: (code: string, id: string) => void };
  };
  type BuiltConfig = {
    output?: string;
    adapter?: unknown;
    integrations?: unknown;
    image?: unknown;
    vite: { define?: unknown; plugins: VitePlugin[]; ssr?: { external?: unknown; noExternal?: unknown } };
  };

  let tmp: string;
  /** argv of every command the adapter ran. */
  let commands: string[][];
  /** The config the build was pointed at (`--config`), if any, as loaded by the stand-in build. */
  let builtConfig: BuiltConfig | undefined;
  /** `ssr.noExternal` the stand-in build resolved from `builtConfig`. */
  let builtNoExternal: unknown;
  /**
   * How the stand-in build behaves: `ignoreConfig` drops `--config` like a
   * `build` script that runs another command last; `nodeOptionsModule` is the source of
   * `@astrojs/node` 10+'s options module; `fail` makes the build exit non-zero.
   */
  let buildBehavior: { ignoreConfig?: boolean; nodeOptionsModule?: string; fail?: boolean };
  const requireModule = createRequire(import.meta.url);

  const writeConfig = (adapterName: string, output = "output: 'server',"): void => {
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      `export default {
  ${output}
  adapter: { name: '${adapterName}', hooks: {} },
  integrations: [{ name: 'user-integration', hooks: {} }],
  image: { service: { entrypoint: 'astro/assets/services/noop' } },
  vite: {
    define: { __USER__: '1' },
    plugins: [{ name: 'user-plugin' }],
    ssr: { external: ['kept-external'], noExternal: ['some-pkg'] },
  },
};
`,
    );
  };

  /** Writes `dist/server/entry.mjs` and returns its path. */
  const writeServerEntry = (source: string): string => {
    const serverDir = path.join(tmp, 'dist', 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    const entry = path.join(serverDir, 'entry.mjs');
    fs.writeFileSync(entry, source);
    return entry;
  };

  const loadConfigs = (): { built: BuiltConfig; app: BuiltConfig } => {
    assert.ok(builtConfig, 'the build must run with a config that bundles the server dependencies');
    const app: { default: BuiltConfig } = requireModule(path.join(tmp, 'astro.config.mjs'));
    return { built: builtConfig, app: app.default };
  };

  /**
   * `ssr.noExternal` as Vite resolves it for `command`: a plugin applies to
   * its `apply` command only, and `true` from a plugin's `config` hook wins
   * over a list in the config.
   */
  const resolvedNoExternal = (vite: BuiltConfig['vite'], command: 'build' | 'serve'): unknown => {
    const fromPlugins = vite.plugins
      .filter((plugin) => plugin.apply === undefined || plugin.apply === command)
      .map((plugin) => plugin.config?.()?.ssr?.noExternal);
    return fromPlugins.includes(true) ? true : vite.ssr?.noExternal;
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-user-adapter-'));
    fs.mkdirSync(path.join(tmp, 'node_modules', 'astro'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'node_modules', 'astro', 'package.json'),
      JSON.stringify({ name: 'astro', version: '5.0.0' }),
    );
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'astro build' } }));
    commands = [];
    builtConfig = undefined;
    builtNoExternal = undefined;
    buildBehavior = {};
    // Stand in for `astro build`: load the config it was pointed at and run
    // the hooks Vite runs for a build (the adapter removes its own file
    // after the build), then emit a server entry.
    mock.method(spawn, 'sync', (bin: string, args: readonly string[]) => {
      commands.push([bin, ...args]);
      if (buildBehavior.fail) throw new Error('astro build exited with code 1');
      const flag = args.indexOf('--config');
      if (flag !== -1 && !buildBehavior.ignoreConfig) {
        // Two directories deep, like the original, so its relative import of
        // the app's config still resolves.
        const copyDir = path.join(tmp, 'node_modules', '.copy-for-test');
        fs.mkdirSync(copyDir, { recursive: true });
        const copy = path.join(copyDir, 'build-config.mjs');
        fs.copyFileSync(path.join(tmp, args[flag + 1]), copy);
        const built: { default: BuiltConfig } = requireModule(copy);
        builtConfig = built.default;
        builtNoExternal = resolvedNoExternal(builtConfig.vite, 'build');
        const { nodeOptionsModule } = buildBehavior;
        if (nodeOptionsModule !== undefined) {
          for (const plugin of builtConfig.vite.plugins.filter((p) => p.apply !== 'serve')) {
            plugin.transform?.handler(nodeOptionsModule, '\0virtual:astro-node:config');
          }
        }
      }
      writeServerEntry('export const handler = () => {};');
    });
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('bundles every dependency into the server output of an app that wires @astrojs/node', () => {
    writeConfig('@astrojs/node');

    astroAdapter({ projectDir: tmp, skipBuild: false });

    loadConfigs();
    assert.strictEqual(builtNoExternal, true, 'the build leaves no dependency as a bare import');
  });

  it('bundles for the default output too, which emits a server for on-demand pages', () => {
    writeConfig('@astrojs/node', '');

    astroAdapter({ projectDir: tmp, skipBuild: false });

    const { built } = loadConfigs();
    assert.strictEqual(builtNoExternal, true);
    assert.strictEqual(built.output, undefined, 'the output mode stays the app\'s');
  });

  it('keeps the adapter and the rest of the config the app wrote', () => {
    writeConfig('@astrojs/node');

    astroAdapter({ projectDir: tmp, skipBuild: false });

    const { built, app } = loadConfigs();
    assert.strictEqual(built.adapter, app.adapter, 'the app keeps its own adapter instance');
    assert.strictEqual(built.output, 'server');
    assert.strictEqual(built.integrations, app.integrations);
    assert.strictEqual(built.image, app.image);
    assert.strictEqual(built.vite.define, app.vite.define);
    assert.deepStrictEqual(built.vite.ssr, app.vite.ssr);
    assert.strictEqual(built.vite.plugins[0], app.vite.plugins[0], 'the app\'s Vite plugins still run, first');
    // The dev server `astro build` starts to sync content collections must
    // see the app's own setting: `noExternal: true` there breaks CJS packages.
    assert.deepStrictEqual(resolvedNoExternal(built.vite, 'serve'), ['some-pkg']);
  });

  it('changes nothing in the project', () => {
    writeConfig('@astrojs/node');
    const packageJson = fs.readFileSync(path.join(tmp, 'package.json'), 'utf-8');

    astroAdapter({ projectDir: tmp, skipBuild: false });

    assert.deepStrictEqual(
      commands.map(([bin, ...args]) => [bin, ...args.slice(0, 2)]),
      [['npm', 'run', 'build']],
      'nothing is installed: the app already has its adapter',
    );
    assert.deepStrictEqual(
      fs.readdirSync(tmp).sort(),
      ['astro.config.mjs', 'dist', 'node_modules', 'package.json'],
      'the build-only config is removed after the build',
    );
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'package.json'), 'utf-8'), packageJson);
  });

  it('builds an app that wires another adapter from its own config, as before', () => {
    writeConfig('@example/other-adapter');

    astroAdapter({ projectDir: tmp, skipBuild: false });

    assert.deepStrictEqual(commands, [['npm', 'run', 'build']]);
  });

  it('fails synth when the build command does not pass --config through to Astro', () => {
    writeConfig('@astrojs/node');
    buildBehavior = { ignoreConfig: true };

    assert.throws(
      () => astroAdapter({ projectDir: tmp, skipBuild: false }),
      (error: HostingError) => {
        assert.strictEqual(error.code, 'AstroBuildConfigNotAppliedError');
        assert.match(error.message, /npm run build -- --config \.hosting\/astro\/config-bridge\.mjs/);
        assert.match(error.resolution, /`npm run build -- --config <file>` passes it only when the `build` script/);
        assert.match(error.resolution, /`npx astro build --config <file>`/);
        return true;
      },
    );
    assert.strictEqual(fs.existsSync(path.join(tmp, '.hosting')), false, 'the bridge is still removed');
  });

  it('names the buildCommand option when that command does not pass --config through', () => {
    writeConfig('@astrojs/node');
    buildBehavior = { ignoreConfig: true };

    assert.throws(
      () => astroAdapter({ projectDir: tmp, skipBuild: false, buildCommand: ['npx', 'astro', 'build'] }),
      (error: HostingError) => {
        assert.strictEqual(error.code, 'AstroBuildConfigNotAppliedError');
        assert.match(error.resolution, /The `buildCommand` option did not pass `--config`/);
        assert.doesNotMatch(error.resolution, /Make your `build` script/);
        return true;
      },
    );
  });

  it('passes --config to the npx astro build fallback without --, which Astro ignores', () => {
    writeConfig('@astrojs/node');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'app' }));

    astroAdapter({ projectDir: tmp, skipBuild: false });

    assert.deepStrictEqual(commands, [['npx', 'astro', 'build', '--config', '.hosting/astro/config-bridge.mjs']]);
    assert.ok(builtConfig, 'the build loaded the bridge config');
  });

  it('keeps -- before --config for a build command the caller sets', () => {
    writeConfig('@astrojs/node');

    astroAdapter({ projectDir: tmp, skipBuild: false, buildCommand: ['pnpm', 'build'] });

    assert.deepStrictEqual(commands, [['pnpm', 'build', '--', '--config', '.hosting/astro/config-bridge.mjs']]);
  });

  it('accepts a build without the config when the app sets vite.ssr.noExternal: true itself', () => {
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      "export default { output: 'server', adapter: { name: '@astrojs/node', hooks: {} }, " +
        "image: { service: { entrypoint: 'astro/assets/services/noop' } }, vite: { ssr: { noExternal: true } } };\n",
    );
    buildBehavior = { ignoreConfig: true };

    assert.doesNotThrow(() => astroAdapter({ projectDir: tmp, skipBuild: false }));
  });

  it('checks that the transparent build used its config too', () => {
    fs.writeFileSync(path.join(tmp, 'astro.config.mjs'), "export default { output: 'server' };\n");
    // An installed `@astrojs/node`, so the bridge installs nothing and can import it.
    const nodeAdapterDir = path.join(tmp, 'node_modules', '@astrojs', 'node');
    fs.mkdirSync(nodeAdapterDir, { recursive: true });
    fs.writeFileSync(
      path.join(nodeAdapterDir, 'package.json'),
      JSON.stringify({ name: '@astrojs/node', version: '9.5.0', type: 'module', main: 'index.js', exports: './index.js' }),
    );
    fs.writeFileSync(
      path.join(nodeAdapterDir, 'index.js'),
      "export default (options) => ({ name: '@astrojs/node', hooks: {}, options });\n",
    );

    astroAdapter({ projectDir: tmp, skipBuild: false });
    assert.ok(builtConfig, 'precondition: the build loaded the transparent bridge');

    buildBehavior = { ignoreConfig: true };
    assert.throws(() => astroAdapter({ projectDir: tmp, skipBuild: false }), { name: 'AstroBuildConfigNotAppliedError' });
  });

  it('rejects @astrojs/node in middleware mode, read from the server entry (Astro 5 and earlier)', () => {
    writeConfig('@astrojs/node');
    // As Astro 5 writes the adapter's options: `JSON.stringify(args, null, 4)`.
    writeServerEntry(
      'const _args = {\n    "mode": "middleware",\n    "client": "file:///app/dist/client/",\n    "port": 4321\n};\n' +
        'const _exports = createExports(_manifest, _args);\n',
    );
    assert.throws(() => astroAdapter({ projectDir: tmp, skipBuild: true }), (error: HostingError) => {
      assert.strictEqual(error.code, 'AstroNodeMiddlewareModeError');
      assert.match(error.resolution, /mode: 'standalone'/);
      return true;
    });

    writeServerEntry('const _args = {"client":"file:///app/dist/client/","mode":"middleware"};\n');
    assert.throws(() => astroAdapter({ projectDir: tmp, skipBuild: true }), { name: 'AstroNodeMiddlewareModeError' });

    writeServerEntry('const _args = {\n    "mode": "standalone",\n    "port": 4321\n};\n');
    assert.doesNotThrow(() => astroAdapter({ projectDir: tmp, skipBuild: true }));
  });

  it('rejects @astrojs/node 10 or later in middleware mode, read from its options module', () => {
    writeConfig('@astrojs/node');
    // As @astrojs/node 10 and 11 serialize their options: one `export const` per option.
    buildBehavior = { nodeOptionsModule: 'export const mode = "middleware";\nexport const port = 4321;' };
    assert.throws(() => astroAdapter({ projectDir: tmp, skipBuild: false }), { name: 'AstroNodeMiddlewareModeError' });
    assert.strictEqual(fs.existsSync(path.join(tmp, '.hosting')), false, 'the bridge is still removed');

    buildBehavior = { nodeOptionsModule: 'export const mode = "standalone";\nexport const port = 4321;' };
    assert.doesNotThrow(() => astroAdapter({ projectDir: tmp, skipBuild: false }));
  });

  it('does not read the server entry of another adapter', () => {
    writeConfig('@example/other-adapter');
    writeServerEntry('const _args = {"mode":"middleware"};\n');

    assert.doesNotThrow(() => astroAdapter({ projectDir: tmp, skipBuild: true }));
  });

  it('names the bundling and vite.ssr.external when the bundled build fails', () => {
    writeConfig('@astrojs/node', '');
    buildBehavior = { fail: true };

    assert.throws(
      () => astroAdapter({ projectDir: tmp, skipBuild: false }),
      (error: HostingError) => {
        assert.strictEqual(error.code, 'AstroBuildError');
        assert.match(error.resolution, /bundles the server dependencies into dist\/server/);
        assert.match(error.resolution, /If only prerendered pages use that package, list it in `vite\.ssr\.external`/);
        return true;
      },
    );
  });

  it('does not name the bundling when the build of another adapter fails', () => {
    writeConfig('@example/other-adapter');
    buildBehavior = { fail: true };
    assert.throws(
      () => astroAdapter({ projectDir: tmp, skipBuild: false }),
      (error: HostingError) => {
        assert.strictEqual(error.code, 'AstroBuildError');
        assert.doesNotMatch(error.resolution, /vite\.ssr\.external/, 'another adapter\'s build is not bundled');
        return true;
      },
    );
  });
});

// `@astrojs/node` raises its minimum Astro version in minor and patch
// releases too, so the Astro major alone doesn't pick a release that installs.
void describe('astroAdapter — the @astrojs/node release for an app without an adapter', () => {
  /** Astro peer range per `@astrojs/node` release, a sample of the published ones. */
  const PUBLISHED: Record<string, string> = {
    '7.0.4': '^4.0.0',
    '8.3.4': '^4.2.0',
    '9.5.3': '^5.14.3',
    '9.5.5': '^5.17.3',
    '10.0.6': '^6.0.0',
    '10.1.1': '^6.3.0',
    '10.1.4': '^6.3.0',
    '11.1.2': '^7.0.0',
    '11.1.15': '^7.2.1',
    '11.2.3': '^7.5.0',
  };

  let tmp: string;
  let commands: string[][];
  let stderr: string;
  /** What `npm view` prints; an `Error` makes it fail. */
  let registryAnswer: string | Error;
  let failingCommand: string | undefined;
  /** The package versions an install command puts in node_modules. */
  let installedByCommand: Record<string, string>;
  let lookups: { command: string[]; options: Parameters<typeof spawn.output>[2] }[];

  const installPackage = (name: string, manifest: Record<string, unknown>): void => {
    const dir = path.join(tmp, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js', ...manifest }));
    fs.writeFileSync(path.join(dir, 'index.js'), '');
  };

  /** Runs the adapter with `astroVersion` installed and returns the commands that ran before the build. */
  const installsFor = (astroVersion: string): string[][] => {
    installPackage('astro', { version: astroVersion });
    commands = [];
    astroAdapter({ projectDir: tmp, skipBuild: false });
    return commands.slice(0, -1);
  };

  const errorFor = (astroVersion: string): HostingError => {
    let caught: HostingError | undefined;
    assert.throws(
      () => installsFor(astroVersion),
      (error: HostingError) => {
        caught = error;
        return true;
      },
    );
    assert.ok(caught);
    return caught;
  };

  const npmInstall = (...spec: string[]): string[] =>
    ['npm', 'install', '--save', '--no-audit', '--no-fund', '--silent', ...spec];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-adapter-node-version-'));
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'astro build' } }));
    fs.writeFileSync(
      path.join(tmp, 'astro.config.mjs'),
      "export default { output: 'server', image: { service: { entrypoint: 'astro/assets/services/noop' } } };\n",
    );
    commands = [];
    stderr = '';
    failingCommand = undefined;
    installedByCommand = {};
    lookups = [];
    registryAnswer = JSON.stringify(
      Object.entries(PUBLISHED).map(([version, range]) => ({ version, 'peerDependencies.astro': range })),
    );
    mock.method(process.stderr, 'write', (chunk: string) => {
      stderr += chunk;
      return true;
    });
    mock.method(spawn, 'output', (...[bin, args, options]: Parameters<typeof spawn.output>) => {
      lookups.push({ command: [bin, ...args], options });
      if (registryAnswer instanceof Error) throw registryAnswer;
      return registryAnswer;
    });
    mock.method(spawn, 'sync', (bin: string, args: readonly string[]) => {
      commands.push([bin, ...args]);
      if (args[0] === failingCommand) throw new Error('Command failed (exit code 1)');
      if (!args.includes('--config')) {
        for (const [name, version] of Object.entries(installedByCommand)) installPackage(name, { version });
        return;
      }
      fs.writeFileSync(path.join(tmp, '.hosting', 'astro', 'bundled'), '');
      fs.mkdirSync(path.join(tmp, 'dist', 'server'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'dist', 'server', 'entry.mjs'), '');
    });
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const [astro, range] of [
    ['4.16.19', '^8'],
    ['5.18.2', '^9'],
    ['6.4.8', '^10'],
    ['7.5.4', '^11'],
    ['7.6.0-beta.1', '^11'],
  ]) {
    it(`installs @astrojs/node ${range} for Astro ${astro}`, () => {
      assert.deepStrictEqual(installsFor(astro), [npmInstall(`@astrojs/node@${range}`)]);
    });
  }

  it('pins the newest release that accepts an Astro older than the newest release needs', () => {
    assert.deepStrictEqual(installsFor('7.4.14'), [npmInstall('--save-exact', '@astrojs/node@11.1.15')]);
  });

  it('skips the releases that need Astro 6.4 on Astro 6.3', () => {
    assert.deepStrictEqual(installsFor('6.3.8'), [npmInstall('--save-exact', '@astrojs/node@10.1.1')]);
  });

  it('looks the release up in the app directory, with a time limit', () => {
    installsFor('7.4.14');
    assert.strictEqual(lookups.length, 1);
    const [{ command, options }] = lookups;
    assert.deepStrictEqual(command.slice(0, 5), ['npm', 'view', '@astrojs/node@>=7', 'version', 'peerDependencies.astro']);
    assert.ok(command.includes('--fetch-retries=1'));
    assert.strictEqual(options.cwd, tmp);
    assert.strictEqual(options.timeout, 30_000);
  });

  it('installs the newest 9.x with npm on an older Astro 5, without a lookup', () => {
    assert.deepStrictEqual(installsFor('5.14.0'), [npmInstall('@astrojs/node@^9')]);
    assert.deepStrictEqual(lookups, []);
  });

  it('stops with the Astro update when npm refuses the newest 9.x on an older Astro 5', () => {
    failingCommand = 'install';
    for (const astro of ['5.14.0', '5.17.2']) {
      const error = errorFor(astro);
      assert.strictEqual(error.code, 'AstroBridgeInstallError');
      assert.ok(error.resolution.includes('astro@^5.17.3 @astrojs/node@^9.5.4`'), error.resolution);
      assert.deepStrictEqual(commands, [npmInstall('@astrojs/node@^9')]);
    }
    assert.doesNotMatch(errorFor('5.17.3').resolution, /astro@\^/);
  });

  for (const [astro, node, warning] of [
    ['6.4.8', '10.1.4', /advisories cover @astrojs\/node 10\.1\.4.*`npm install .*astro@latest @astrojs\/node@latest`/],
    ['7.4.14', '11.1.11', /advisories cover @astrojs\/node 11\.1\.11/],
    ['7.4.14', '11.1.12', /11\.1\.12 is not the newest release/],
    ['7.4.14', '11.1.15', /11\.1\.15 is not the newest release.*`npm install .*astro@\^7\.5\.0 @astrojs\/node@\^11\.2\.0`/],
    ['7.5.4', '11.2.3', undefined],
  ] as const) {
    it(`${warning ? 'warns' : 'does not warn'} after it installs @astrojs/node ${node} for Astro ${astro}`, () => {
      installedByCommand = { '@astrojs/node': node };
      installsFor(astro);
      if (warning) assert.match(stderr, warning);
      else assert.doesNotMatch(stderr, /⚠️/);
    });
  }

  for (const { lockfile, command, exact } of [
    { lockfile: 'pnpm-lock.yaml', command: ['pnpm', 'add', '--silent'], exact: ['--save-exact'] },
    { lockfile: 'yarn.lock', command: ['yarn', 'add', '--silent'], exact: [] },
    { lockfile: 'bun.lock', command: ['bun', 'add'], exact: [] },
  ]) {
    it(`installs the newest 9.x on Astro 5 with ${command[0]}, and looks the release up on other majors`, () => {
      fs.writeFileSync(path.join(tmp, lockfile), '');
      assert.deepStrictEqual(installsFor('5.14.0'), [[...command, '@astrojs/node@^9']]);
      assert.deepStrictEqual(installsFor('7.4.14'), [[...command, ...exact, '@astrojs/node@11.1.15']]);
    });
  }

  it('reads the single object npm prints when one release matches', () => {
    registryAnswer = JSON.stringify({ version: '11.1.15', 'peerDependencies.astro': '^7.2.1' });
    assert.deepStrictEqual(installsFor('7.4.14'), [npmInstall('@astrojs/node@^11')]);
  });

  it('fails before the install when no release accepts the installed Astro', () => {
    const error = errorFor('8.0.0');
    assert.strictEqual(error.code, 'AstroBridgeInstallError');
    assert.match(error.message, /No @astrojs\/node release accepts the installed Astro 8\.0\.0/);
    assert.match(error.resolution, /`npm install .*astro@latest @astrojs\/node@latest`/);
    assert.deepStrictEqual(commands, []);
  });

  it('uses the release line of the Astro major when the lookup fails', () => {
    registryAnswer = new Error('Command failed (exit code 1): npm view');
    assert.deepStrictEqual(installsFor('6.4.8'), [npmInstall('@astrojs/node@^10')]);
    assert.match(stderr, /Could not look up which @astrojs\/node releases accept Astro 6\.4\.8/);

    // A registry that serves no peer ranges can't say which release fits either.
    registryAnswer = JSON.stringify([{ version: '10.1.4' }]);
    assert.deepStrictEqual(installsFor('6.4.8'), [npmInstall('@astrojs/node@^10')]);
    // The newest 10.x and 11.x don't run on these.
    assert.deepStrictEqual(installsFor('6.2.2'), [npmInstall('--save-exact', '@astrojs/node@10.0.6')]);
    assert.deepStrictEqual(installsFor('6.3.8'), [npmInstall('--save-exact', '@astrojs/node@10.1.1')]);
    assert.deepStrictEqual(installsFor('7.2.3'), [npmInstall('--save-exact', '@astrojs/node@11.1.15')]);
    assert.deepStrictEqual(installsFor('7.5.5'), [npmInstall('--save-exact', '@astrojs/node@11.1.15')]);
  });


  for (const [astro, lockfile, command] of [
    ['6.0.0', 'package-lock.json', 'npm install --save --no-audit --no-fund astro@^6.4.0 @astrojs/node@^10.1.4'],
    ['6.0.6', 'pnpm-lock.yaml', 'pnpm add astro@^6.4.0 @astrojs/node@^10.1.4'],
    ['7.0.0', 'pnpm-lock.yaml', 'pnpm add astro@^7.5.0 @astrojs/node@^11.2.0'],
    ['7.2.2', 'package-lock.json', 'npm install --save --no-audit --no-fund astro@^7.5.0 @astrojs/node@^11.2.0'],
  ]) {
    it(`stops before the install on Astro ${astro} (${lockfile})`, () => {
      fs.writeFileSync(path.join(tmp, lockfile), '');
      const error = errorFor(astro);
      assert.strictEqual(error.code, 'AstroBridgeInstallError');
      assert.ok(error.message.includes(`the installed Astro ${astro} lack security fixes`), error.message);
      assert.ok(error.resolution.includes(`\`${command}\``), error.resolution);
      assert.deepStrictEqual(commands, []);
    });
  }

  for (const adapter of ['', "adapter: { name: '@astrojs/node' }, "]) {
    for (const { astro, node, update, serves } of [
      { astro: '7.2.1', node: '11.1.3', update: 'astro@^7.5.0 @astrojs/node@^11.2.0', serves: ['7.2.3', '11.1.3'] },
      { astro: '6.3.0', node: '10.0.6', update: '--save-exact @astrojs/node@10.1.1', serves: ['6.2.2', '10.0.6'] },
      { astro: '6.4.8', node: '10.0.6', update: '@astrojs/node@^10.1.4', serves: ['6.4.8', '10.1.1'] },
    ]) {
      it(`fails on Astro ${astro} with an installed @astrojs/node ${node} (${adapter ? 'own' : 'no'} adapter)`, () => {
        fs.writeFileSync(
          path.join(tmp, 'astro.config.mjs'),
          `export default { output: 'server', ${adapter}image: { service: { entrypoint: 'astro/assets/services/noop' } } };\n`,
        );
        installPackage('@astrojs/node', { version: node });
        const error = errorFor(astro);
        assert.strictEqual(error.code, 'AstroNodeVersionError');
        assert.ok(error.resolution.includes(` ${update}\``), error.resolution);

        installPackage('@astrojs/node', { version: serves[1] });
        assert.deepStrictEqual(installsFor(serves[0]), []);
      });
    }
  }

  it('fails when the install also updates Astro to a version the installed release cannot start on', () => {
    installedByCommand = { '@astrojs/node': '10.0.6', astro: '6.4.8' };
    const error = errorFor('6.2.2');
    assert.strictEqual(error.code, 'AstroNodeVersionError');
    assert.match(error.message, /Astro 6\.4\.8 is installed/);
  });

  it('builds with the @astrojs/node 11.1.2 an Astro 7.0.0 app already has', () => {
    installPackage('@astrojs/node', { version: '11.1.2', peerDependencies: { astro: '^7.0.0' } });
    assert.deepStrictEqual(installsFor('7.0.0'), []);
    assert.doesNotMatch(stderr, /accepts Astro/);
  });

  it('names the update of both packages when Astro 7.0.0 has an @astrojs/node 9', () => {
    installPackage('@astrojs/node', { version: '9.5.5', peerDependencies: { astro: '^5.17.3' } });
    assert.deepStrictEqual(installsFor('7.0.0'), []);
    assert.ok(stderr.includes('astro@^7.5.0 @astrojs/node@^11.2.0`'), stderr);
  });

  it('suggests the command for the installed Astro when the install fails', () => {
    failingCommand = 'install';
    const error = errorFor('7.4.14');
    assert.strictEqual(error.code, 'AstroBridgeInstallError');
    assert.match(error.resolution, /`npm install --save --no-audit --no-fund --save-exact @astrojs\/node@11\.1\.15`/);
  });

  for (const [astro, node, astroRange] of [
    ['5.7.0', '9.5.5', '^5.17.3'],
    ['7.4.14', '11.2.3', '^7.5.0'],
    ['4.0.0', '7.0.4', '^4.0.0'],
  ]) {
    it(`does not warn about an installed @astrojs/node ${node} on Astro ${astro}`, () => {
      installPackage('@astrojs/node', { version: node, peerDependencies: { astro: astroRange } });

      assert.deepStrictEqual(installsFor(astro), []);
      assert.doesNotMatch(stderr, /accepts Astro/);
    });
  }

  it('keeps an installed @astrojs/node made for another Astro major, and names the fix', () => {
    installPackage('@astrojs/node', { version: '9.5.5', peerDependencies: { astro: '^5.17.3' } });

    assert.deepStrictEqual(installsFor('7.4.14'), []);
    assert.match(stderr, /@astrojs\/node 9\.5\.5 accepts Astro \^5\.17\.3, but Astro 7\.4\.14 is installed/);

    failingCommand = 'run';
    const error = errorFor('7.4.14');
    assert.strictEqual(error.code, 'AstroBuildError');
    assert.match(error.resolution, /Run `npm install .*--save-exact @astrojs\/node@11\.1\.15`/);

    fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), '');
    assert.match(errorFor('7.4.14').resolution, /Run `pnpm add --save-exact @astrojs\/node@11\.1\.15`/);
  });
});
