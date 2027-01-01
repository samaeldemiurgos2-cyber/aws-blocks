// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { App, Duration, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { HostingConstruct } from './hosting_construct.js';
import { CdnConstruct } from './cdn_construct.js';
import { createSecurityHeadersPolicy } from './security_headers.js';
import type { DeployManifest } from '../manifest/types.js';
import type { SkewProtectionConfig } from './skew_protection.js';

// ============================================================================
// Atomic deploy window (403 elimination)
// ============================================================================
//
// Redeploys must be atomic for new/cookieless visitors: the KVS edge router
// rewrites every static request to `/builds/<buildId>/...` where `buildId`
// comes from the KVS route table. The KvKeys custom resource WRITES that table,
// so it must NOT run until that build's assets have been uploaded to the
// OAC-protected S3 bucket. Otherwise the route table flips to the new buildId
// before the objects exist and CloudFront returns 403 Access Denied for the
// duration of the deploy.
//
// These tests assert the synthesized CloudFormation ordering: the KvKeys
// custom resource (RouteStoreKeys) DependsOn every asset BucketDeployment
// custom resource.

type CfnTemplate = {
  Resources: Record<
    string,
    { Type: string; DependsOn?: string[]; Properties?: Record<string, unknown> }
  >;
};

let tmpDir: string;

const createStaticDir = (): string => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-atomic-test-'));
  fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
  // a content-hashed (immutable) asset and a mutable one so multiple asset
  // deployments are emitted.
  fs.writeFileSync(path.join(tmpDir, 'app.abcd1234.js'), 'console.log(1)');
  fs.writeFileSync(path.join(tmpDir, 'logo.png'), 'PNG');
  return tmpDir;
};

const createBundleDir = (): string => {
  const dir = path.join(tmpDir, 'bundle');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    'export const handler = async () => {};',
  );
  return dir;
};

const synth = (
  manifest: DeployManifest,
  skewProtection?: SkewProtectionConfig,
): CfnTemplate => {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  new HostingConstruct(stack, 'Hosting', {
    manifest,
    skipRegionValidation: true,
    ...(skewProtection ? { skewProtection } : {}),
  });
  return Template.fromStack(stack).toJSON() as CfnTemplate;
};

const resourceIdsOfType = (tpl: CfnTemplate, type: string): string[] =>
  Object.entries(tpl.Resources)
    .filter(([, r]) => r.Type === type)
    .map(([id]) => id);

/**
 * Logical ids of the asset BucketDeployments that write the new build's
 * `builds/<id>/` prefix. Excludes `IsrCacheSeed`: that deployment targets the
 * separate ISR cache bucket (NOT the build prefix) and is intentionally not a
 * dependency of the build-id functions, so a future ISR test that adds a
 * `cache.seedDirectory` must not make these "DependsOn every deployment"
 * assertions fail.
 */
const assetDeploymentIds = (tpl: CfnTemplate): string[] =>
  resourceIdsOfType(tpl, 'Custom::CDKBucketDeployment').filter(
    (id) => !/IsrCacheSeed/.test(id),
  );

/**
 * Logical ids of the KvKeys custom resource(s) that write the KVS route table
 * (the cutover atom — flipping `buildId`/routes to the new build). Under KVS
 * routing this replaces the old build-id CloudFront Functions as the gated
 * resource.
 */
const cutoverResourceIds = (tpl: CfnTemplate): string[] =>
  Object.entries(tpl.Resources)
    .filter(
      ([id, r]) =>
        r.Type === 'AWS::CloudFormation::CustomResource' &&
        /RouteStoreKeys/.test(id),
    )
    .map(([id]) => id);

const assertCutoverWaitsForDeployments = (
  tpl: CfnTemplate,
  cutoverIds: string[],
  deployments: string[],
): void => {
  assert.ok(
    cutoverIds.length >= 1,
    'expected the KvKeys (RouteStoreKeys) cutover custom resource',
  );
  assert.ok(
    deployments.length >= 1,
    'expected at least one asset BucketDeployment',
  );
  for (const crId of cutoverIds) {
    const dependsOn = tpl.Resources[crId].DependsOn ?? [];
    for (const dep of deployments) {
      assert.ok(
        dependsOn.includes(dep),
        `KvKeys cutover resource ${crId} must DependsOn asset deployment ${dep} ` +
          `(found: ${JSON.stringify(dependsOn)})`,
      );
    }
  }
};

void describe('Atomic deploy - build-id cutover waits for asset uploads', () => {
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  void it('viewer-request function DependsOn every asset BucketDeployment (skew enabled, default)', () => {
    const staticDir = createStaticDir();
    const tpl = synth({
      version: 1,
      compute: {},
      staticAssets: {
        directory: staticDir,
        immutablePaths: ['*.abcd1234.js'],
      },
      routes: [{ pattern: '/*', target: 'static' }],
      buildId: 'atomic-skew-1',
    });

    const deployments = assetDeploymentIds(tpl);
    assert.ok(
      deployments.length >= 2,
      `expected multiple asset deployments, got ${deployments.length}`,
    );
    // The cutover atom (KvKeys route-table write) must wait for the uploads,
    // whether or not skew protection is on (skew only changes a cookie read in
    // the router, not the cutover mechanism).
    assertCutoverWaitsForDeployments(
      tpl,
      cutoverResourceIds(tpl),
      deployments,
    );
  });

  void it('route-table cutover DependsOn asset deployments (skew disabled)', () => {
    const staticDir = createStaticDir();
    const tpl = synth(
      {
        version: 1,
        compute: {},
        staticAssets: {
          directory: staticDir,
          immutablePaths: ['*.abcd1234.js'],
        },
        routes: [{ pattern: '/*', target: 'static' }],
        buildId: 'atomic-noskew-1',
      },
      { enabled: false },
    );

    assertCutoverWaitsForDeployments(
      tpl,
      cutoverResourceIds(tpl),
      assetDeploymentIds(tpl),
    );
  });

  void it('SSR build-id function waits for the error-page deployment too', () => {
    const staticDir = createStaticDir();
    const bundleDir = createBundleDir();
    const tpl = synth({
      version: 1,
      compute: {
        default: {
          type: 'handler',
          bundle: bundleDir,
          handler: 'index.handler',
          placement: 'regional',
          streaming: true,
          runtime: 'nodejs24.x',
        },
      },
      staticAssets: {
        directory: staticDir,
        immutablePaths: ['*.abcd1234.js'],
      },
      routes: [
        { pattern: '/_next/static/*', target: 'static' },
        { pattern: '/*', target: 'default' },
      ],
      buildId: 'atomic-ssr-1',
    });

    const deployments = assetDeploymentIds(tpl);
    // SSR mode ships the built-in error page under builds/<id>/ as well, and
    // it must also land before the cutover.
    assert.ok(
      deployments.some((id) => /ErrorPageDeployment/.test(id)),
      `expected an ErrorPageDeployment in SSR mode, got ${JSON.stringify(deployments)}`,
    );
    assertCutoverWaitsForDeployments(
      tpl,
      cutoverResourceIds(tpl),
      deployments,
    );
  });

  void it('route-table cutover DependsOn every asset BucketDeployment (assetPrefix / Next.js)', () => {
    const staticDir = createStaticDir();
    const tpl = synth({
      version: 1,
      compute: {},
      assetPrefix: '/cdn-static',
      staticAssets: {
        directory: staticDir,
        immutablePaths: ['*.abcd1234.js'],
      },
      routes: [{ pattern: '/*', target: 'static' }],
      buildId: 'atomic-prefix-1',
    });

    // assetPrefix is now handled inside the KVS router (stored in the route
    // table), so the cutover atom remains the KvKeys write — it must wait for
    // the asset uploads regardless of assetPrefix.
    assertCutoverWaitsForDeployments(
      tpl,
      cutoverResourceIds(tpl),
      assetDeploymentIds(tpl),
    );
  });

  void it('route-table cutover DependsOn every permission CloudFront needs to reach the origins', () => {
    const staticDir = createStaticDir();
    const bundle = createBundleDir();
    const handler = {
      type: 'handler',
      bundle,
      handler: 'index.handler',
      placement: 'regional',
    } as const;
    const tpl = synth({
      version: 1,
      compute: { default: { ...handler, streaming: true }, api: handler },
      imageOptimization: { bundle, handler: 'index.handler', formats: ['webp'], sizes: [640] },
      staticAssets: { directory: staticDir },
      routes: [
        { pattern: '/_next/static/*', target: 'static' },
        { pattern: '/api/*', target: 'api' },
        { pattern: '/*', target: 'default' },
      ],
      buildId: 'atomic-grants-1',
    });

    const grants = Object.entries(tpl.Resources)
      .filter(
        ([, r]) =>
          ['AWS::S3::BucketPolicy', 'AWS::Lambda::Permission'].includes(r.Type) &&
          JSON.stringify(r.Properties).includes('cloudfront.amazonaws.com'),
      )
      .map(([id]) => id);
    for (const grant of [
      'BucketPolicy',
      'LambdaUrlPermissionapi',
      'CloudFrontOACInvokeapi',
      'LambdaUrlPermissionimageoptimization',
      'CloudFrontOACInvokeimageoptimization',
    ]) {
      assert.ok(grants.some((id) => id.includes(grant)), `expected the grant ${grant}`);
    }

    const [cutoverId] = cutoverResourceIds(tpl);
    const dependsOn = tpl.Resources[cutoverId].DependsOn ?? [];
    const missing = grants.filter((id) => !dependsOn.includes(id));
    assert.deepStrictEqual(missing, [], `${cutoverId} must wait for every CloudFront grant`);
  });
});

// ============================================================================
// Self-enforcing guard (synth-time validation in CdnConstruct)
// ============================================================================
//
// The wiring that gates the build-id cutover on the asset uploads lives in the
// hosting construct (a loop calling `cdn.addBuildAssetDependency(dep)`). If a
// future change removes that loop - or adds a new asset BucketDeployment
// without registering it - the build-id functions would publish before the
// assets land and the 403 window silently re-opens. CdnConstruct carries a
// node validation that fails synth in that case, scoped so it never
// false-positives on a CdnConstruct that genuinely has no asset deployments.

void describe('Atomic deploy - CdnConstruct self-enforcing dependency guard', () => {
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const guardManifest = (
    buildId: string,
    directory: string,
  ): DeployManifest => ({
    version: 1,
    compute: {},
    staticAssets: { directory },
    routes: [{ pattern: '/*', target: 'static' }],
    buildId,
  });

  void it('synth fails when an asset BucketDeployment is left unregistered', () => {
    const staticDir = createStaticDir();
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    const bucket = new Bucket(stack, 'Bucket');
    const policy = createSecurityHeadersPolicy(stack, 'SH', {});
    // CdnConstruct creates the build-id CloudFront function(s)...
    new CdnConstruct(stack, 'Cdn', {
      bucket,
      manifest: guardManifest('guard-violate-1', staticDir),
      securityHeadersPolicy: policy,
    });
    // ...and an asset BucketDeployment writes the build prefix, but we
    // deliberately DON'T call cdn.addBuildAssetDependency(dep). This is the
    // exact regression that re-opens the 403 deploy window, so synth must fail.
    new BucketDeployment(stack, 'OrphanAssetDeployment', {
      sources: [Source.asset(staticDir)],
      destinationBucket: bucket,
      destinationKeyPrefix: 'builds/guard-violate-1/',
      prune: false,
    });
    assert.throws(
      () => Template.fromStack(stack),
      /addBuildAssetDependency/,
      'expected synth to fail when an asset deployment is left unregistered',
    );
  });

  void it('synth succeeds when the asset BucketDeployment IS registered', () => {
    const staticDir = createStaticDir();
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    const bucket = new Bucket(stack, 'Bucket');
    const policy = createSecurityHeadersPolicy(stack, 'SH', {});
    const cdn = new CdnConstruct(stack, 'Cdn', {
      bucket,
      manifest: guardManifest('guard-ok-1', staticDir),
      securityHeadersPolicy: policy,
    });
    const dep = new BucketDeployment(stack, 'AssetDeployment', {
      sources: [Source.asset(staticDir)],
      destinationBucket: bucket,
      destinationKeyPrefix: 'builds/guard-ok-1/',
      prune: false,
    });
    cdn.addBuildAssetDependency(dep);
    assert.doesNotThrow(() => Template.fromStack(stack));
  });

  void it('synth succeeds for a standalone CdnConstruct with no asset deployments', () => {
    const staticDir = createStaticDir();
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    const bucket = new Bucket(stack, 'Bucket');
    const policy = createSecurityHeadersPolicy(stack, 'SH', {});
    // No BucketDeployment in the stack at all -> the guard must not fire
    // (mirrors the 50 standalone CdnConstruct unit tests).
    new CdnConstruct(stack, 'Cdn', {
      bucket,
      manifest: guardManifest('guard-noassets-1', staticDir),
      securityHeadersPolicy: policy,
    });
    assert.doesNotThrow(() => Template.fromStack(stack));
  });
});

// ============================================================================
// Server-rendered HTML goes live only after the route-table cutover
// ============================================================================
//
// The KVS router resolves `/assets/*` against the build its route table names.
// A server that renders the NEW build's HTML before that table points at the
// new build hands browsers hashed asset URLs that the router still resolves
// against the PREVIOUS build: they 404 and the page never hydrates. So
// whatever the server origin invokes (the function, or the alias that pins
// a published version) must update only after RouteStoreKeys, directly or
// transitively. And the stack must stay free of cycles, or CloudFormation
// rejects it.

type CfnResourceJson = CfnTemplate['Resources'][string];

/** Logical ids a value references through `Ref` / `Fn::GetAtt` (pseudo parameters excluded). */
const referencedIds = (value: unknown, out: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(value)) {
    for (const v of value) referencedIds(v, out);
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'Ref' && typeof v === 'string' && !v.startsWith('AWS::')) out.add(v);
      else if (key === 'Fn::GetAtt' && Array.isArray(v) && typeof v[0] === 'string') out.add(v[0]);
      else referencedIds(v, out);
    }
  }
  return out;
};

/** Every resource a resource waits for: its `DependsOn` plus every resource its properties reference. */
const directDeps = (tpl: CfnTemplate, id: string): string[] => {
  const r = tpl.Resources[id] as CfnResourceJson & { Condition?: string };
  const deps = new Set<string>(r.DependsOn ?? []);
  for (const ref of referencedIds(r.Properties)) if (tpl.Resources[ref]) deps.add(ref);
  return [...deps];
};

const waitsFor = (tpl: CfnTemplate, from: string, target: string): boolean => {
  const seen = new Set<string>();
  const stack = [from];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    for (const dep of directDeps(tpl, id)) {
      if (dep === target) return true;
      if (!seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  return false;
};

/** A dependency cycle, as a list of logical ids, or undefined when the template has none. */
const findCycle = (tpl: CfnTemplate): string[] | undefined => {
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    state.set(id, 'visiting');
    path.push(id);
    for (const dep of directDeps(tpl, id)) {
      if (state.get(dep) === 'visiting') return [...path.slice(path.indexOf(dep)), dep];
      if (!state.has(dep)) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    path.pop();
    state.set(id, 'done');
    return undefined;
  };
  for (const id of Object.keys(tpl.Resources)) {
    if (!state.has(id)) {
      const cycle = visit(id);
      if (cycle) return cycle;
    }
  }
  return undefined;
};

/** The Lambda resources (function, alias or version) the SSR REST API's methods invoke. */
const ssrInvokeTargets = (tpl: CfnTemplate): string[] => {
  const targets = new Set<string>();
  for (const [id, r] of Object.entries(tpl.Resources)) {
    if (r.Type !== 'AWS::ApiGateway::Method' || !/SsrRestApi/.test(id)) continue;
    const integration = (r.Properties?.Integration ?? {}) as { Uri?: unknown };
    for (const ref of referencedIds(integration.Uri)) {
      if (/^AWS::Lambda::(Function|Alias|Version)$/.test(tpl.Resources[ref]?.Type ?? '')) targets.add(ref);
    }
  }
  return [...targets];
};

void describe('Atomic deploy - server-rendered HTML waits for the route-table cutover', () => {
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const ssrManifest = (buildId: string, streaming: boolean): DeployManifest => ({
    version: 1,
    compute: {
      default: {
        type: 'handler',
        bundle: createBundleDir(),
        handler: 'index.handler',
        placement: 'regional',
        streaming,
        runtime: 'nodejs24.x',
      },
    },
    staticAssets: { directory: tmpDir, immutablePaths: ['*.abcd1234.js'] },
    routes: [
      { pattern: '/assets/*', target: 'static' },
      { pattern: '/*', target: 'default' },
    ],
    buildId,
  });

  const assertServerWaitsForCutover = (tpl: CfnTemplate): void => {
    const [cutoverId] = cutoverResourceIds(tpl);
    assert.ok(cutoverId, 'expected the RouteStoreKeys cutover custom resource');
    const targets = ssrInvokeTargets(tpl);
    assert.ok(targets.length > 0, 'expected the SSR REST API to invoke a Lambda function, alias or version');
    for (const target of targets) {
      assert.ok(
        waitsFor(tpl, target, cutoverId),
        `the SSR origin invokes ${target} (${tpl.Resources[target].Type}), which updates without waiting for ` +
          `${cutoverId}: new HTML would be served while the router still resolves the previous build's assets`,
      );
    }
    assert.strictEqual(findCycle(tpl), undefined, 'the template must have no dependency cycle');
  };

  for (const streaming of [true, false]) {
    void it(`the SSR origin's Lambda target updates only after RouteStoreKeys (${streaming ? 'streaming' : 'buffered'})`, () => {
      createStaticDir();
      assertServerWaitsForCutover(synth(ssrManifest(`atomic-ssr-html-${streaming}`, streaming)));
    });
  }

  void it("the SSR origin's Lambda target updates only after RouteStoreKeys (provisioned concurrency)", () => {
    createStaticDir();
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    new HostingConstruct(stack, 'Hosting', {
      manifest: ssrManifest('atomic-ssr-html-pc', true),
      skipRegionValidation: true,
      compute: { provisionedConcurrency: 2 },
    });
    const tpl = Template.fromStack(stack).toJSON() as CfnTemplate;
    const targets = ssrInvokeTargets(tpl);
    assert.ok(
      targets.every((id) => tpl.Resources[id].Type === 'AWS::Lambda::Alias'),
      `expected the warm alias as the SSR target, got ${JSON.stringify(targets)}`,
    );
    assertServerWaitsForCutover(tpl);
  });

  void it('the API keeps its grant on the unqualified function for hosts still on the previous deployment', () => {
    createStaticDir();
    const tpl = synth(ssrManifest('atomic-ssr-html-grant', true));
    const fnIds = resourceIdsOfType(tpl, 'AWS::Lambda::Function').filter((id) => /Computedefault/.test(id));
    assert.strictEqual(fnIds.length, 1, `expected one SSR function, got ${JSON.stringify(fnIds)}`);
    const grants = Object.entries(tpl.Resources).filter(
      ([, r]) =>
        r.Type === 'AWS::Lambda::Permission' &&
        r.Properties?.Principal === 'apigateway.amazonaws.com' &&
        JSON.stringify(r.Properties?.FunctionName) === JSON.stringify({ 'Fn::GetAtt': [fnIds[0], 'Arn'] }),
    );
    // The logical id LambdaIntegration gave the grant when it targeted the
    // function, so an upgraded stack keeps the resource instead of deleting it.
    assert.ok(
      grants.some(([id]) => /SsrRestApiApiPermissionApiScoped.*HostingComputedefaultFunction[0-9A-F]{8}/.test(id)),
      `expected the API's grant on the unqualified SSR function, got ${JSON.stringify(grants.map(([id]) => id))}`,
    );
  });

  void it('the warmup schedule warms the alias the SSR REST API invokes, not $LATEST', () => {
    createStaticDir();
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    new HostingConstruct(stack, 'Hosting', {
      manifest: ssrManifest('atomic-ssr-html-warmup', true),
      skipRegionValidation: true,
      compute: { warmup: { rate: Duration.minutes(5) } },
    });
    const tpl = Template.fromStack(stack).toJSON() as CfnTemplate;
    const [target] = ssrInvokeTargets(tpl);
    const rules = resourceIdsOfType(tpl, 'AWS::Events::Rule').filter((id) => /WarmupSchedule/.test(id));
    assert.strictEqual(rules.length, 1, 'expected the warmup schedule');
    const warmed = referencedIds((tpl.Resources[rules[0]].Properties as { Targets?: unknown }).Targets);
    assert.ok(warmed.has(target), `the warmup must invoke ${target}, got ${JSON.stringify([...warmed])}`);
  });

  void it('the alias pins a published version, so the function code update alone serves nothing new', () => {
    createStaticDir();
    const tpl = synth(ssrManifest('atomic-ssr-html-alias', true));
    for (const target of ssrInvokeTargets(tpl)) {
      assert.strictEqual(tpl.Resources[target].Type, 'AWS::Lambda::Alias', `${target} should be an alias`);
      const version = referencedIds(tpl.Resources[target].Properties?.FunctionVersion);
      assert.ok(
        [...version].some((id) => tpl.Resources[id]?.Type === 'AWS::Lambda::Version'),
        `${target} must point at a published version, not $LATEST`,
      );
    }
  });
});
