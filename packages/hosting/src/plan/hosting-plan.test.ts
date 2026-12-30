// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DeployManifest, RouteBehavior } from '../manifest/types.js';
import { buildHostingPlan, ORIGIN_IDS } from './hosting-plan.js';

const manifestWith = (routes: RouteBehavior[], extra: Partial<DeployManifest> = {}): DeployManifest => ({
  version: 1,
  compute: {},
  staticAssets: { directory: '/tmp/static' },
  routes,
  ...extra,
});

describe('buildHostingPlan — origins', () => {
  it('always includes the static origin', () => {
    const plan = buildHostingPlan({
      manifest: manifestWith([]),
      buildId: 'b1',
      hasServer: false,
      hasImage: false,
    });
    assert.deepEqual(plan.origins, [{ id: ORIGIN_IDS.static, kind: 'static' }]);
  });

  it('adds server and image origins when present', () => {
    const plan = buildHostingPlan({
      manifest: manifestWith([]),
      buildId: 'b1',
      hasServer: true,
      hasImage: true,
    });
    assert.deepEqual(plan.origins, [
      { id: ORIGIN_IDS.static, kind: 'static' },
      { id: ORIGIN_IDS.server, kind: 'server' },
      { id: ORIGIN_IDS.image, kind: 'image' },
    ]);
  });
});

describe('buildHostingPlan — routes, redirects, headers', () => {
  it('exposes the neutral route table and basePath-resolves redirects + headers', () => {
    const manifest = manifestWith([{ pattern: '/a', target: 'static' }], {
      basePath: '/app',
      redirects: [{ source: '/old', destination: '/new', statusCode: 308 }],
      headers: [{ source: '/secure/*', headers: { 'X-Frame-Options': 'DENY' } }],
    });
    const plan = buildHostingPlan({ manifest, buildId: 'b1', hasServer: true, hasImage: false });

    assert.equal(plan.routes.entries[0]?.pattern, '/app/a');
    assert.deepEqual(plan.routes.redirects, [
      { source: '/app/old', destination: '/app/new', statusCode: 308 },
    ]);
    assert.deepEqual(plan.routes.headers, [
      { pattern: '/app/secure/*', headers: { 'X-Frame-Options': 'DENY' } },
    ]);
  });

  it('leaves an absolute redirect destination as written (no basePath, no slash collapsing)', () => {
    for (const basePath of [undefined, '/app']) {
      const manifest = manifestWith([{ pattern: '/a', target: 'static' }], {
        ...(basePath ? { basePath } : {}),
        redirects: [{ source: '/moved', destination: 'https://example.org/new//page', statusCode: 301 }],
      });
      const plan = buildHostingPlan({ manifest, buildId: 'b1', hasServer: false, hasImage: false });
      assert.equal(plan.routes.redirects[0]?.destination, 'https://example.org/new//page', `basePath ${basePath}`);
    }
  });

  it('drops the query by default only when the destination is on another site', () => {
    const dropQueryOf = (destination: string, dropQuery?: boolean) =>
      buildHostingPlan({
        manifest: manifestWith([], { redirects: [{ source: '/old', destination, statusCode: 301, dropQuery }] }),
        buildId: 'b1',
        hasServer: false,
        hasImage: false,
      }).routes.redirects[0]?.dropQuery;
    for (const to of [
      'https://example.org/a', 'http://example.org', 'HtTpS://example.org/*', '//example.org/a', '\\\\example.org', '/\\example.org', ' https://example.org', 'mailto:a@example.org',
      // Same host for a page with that scheme, another host otherwise.
      'https:/x', 'http:x',
      // Browsers strip tabs and line breaks anywhere, and leading control characters.
      '/\t/example.org/x', '/\n/example.org', '/\r\\example.org', 'ht\ttps://example.org', '\u0001//example.org',
      // Not a valid URL.
      'https://', 'https://*.example.org:port/*',
    ]) {
      assert.equal(dropQueryOf(to), true, to);
      assert.equal(dropQueryOf(to, false), false, `${to} with dropQuery: false`);
    }
    for (const to of ['/new', '/', '/new/*', '*', 'new', '/new?next=https://example.org', '/new#a://b', '/a:b', '/https://example.org', '/[id]/*', '/:slug', '/a\tb', '/%09/example.org']) {
      assert.equal(dropQueryOf(to), undefined, to);
      assert.equal(dropQueryOf(to, true), true, `${to} with dropQuery: true`);
    }
  });
});

describe('buildHostingPlan — policies + release', () => {
  it('carries the cross-cutting policy flags and buildId', () => {
    const manifest = manifestWith([], {
      basePath: '/app',
      assetPrefix: '/cdn',
      imageOptimization: { bundle: '/x', handler: 'h', formats: [], sizes: [], baseURL: '/_ipx' },
      staticAssets: { directory: '/tmp/static', spaFallback: true },
    });
    const plan = buildHostingPlan({
      manifest,
      buildId: 'build-123',
      hasServer: true,
      hasImage: true,
      wwwRedirect: 'toApex',
      skewEnabled: true,
    });

    assert.deepEqual(plan.policies, {
      basePath: '/app',
      assetPrefix: '/cdn',
      imagePrefix: '/_ipx',
      spaFallback: true,
      hasServer: true,
      wwwRedirect: 'toApex',
      skewEnabled: true,
    });
    assert.equal(plan.release.buildId, 'build-123');
  });

  it('defaults skewEnabled/spaFallback to false and imagePrefix to undefined without an image origin', () => {
    const plan = buildHostingPlan({
      manifest: manifestWith([]),
      buildId: 'b1',
      hasServer: false,
      hasImage: false,
    });
    assert.equal(plan.policies.skewEnabled, false);
    assert.equal(plan.policies.spaFallback, false);
    assert.equal(plan.policies.imagePrefix, undefined);
  });
});
