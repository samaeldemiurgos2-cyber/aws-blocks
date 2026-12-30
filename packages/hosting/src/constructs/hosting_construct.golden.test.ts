// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Golden regression guard for the DEFAULT CloudFront path.
 *
 * The sibling `*.snapshot.test.ts` only smoke-checks that synth produces
 * resources; it does NOT catch logical-ID / resource drift — which is the exact
 * danger of any refactor that touches the CloudFront construction path (a moved
 * logical ID makes CloudFormation REPLACE the resource → S3 data loss / CF domain
 * churn; see hosting-revamp doc 10 §10.1).
 *
 * This test pins the WHOLE template of the default CloudFront stack (SPA + SSR)
 * to a committed golden (`*.template.json`), normalized only for content hashes
 * (asset hashes change with any bundled file). Any rename / add / drop of a
 * resource, and any byte change in one (the KVS router function's code, a
 * distribution property), fails here, locally, with no deploy.
 *
 * Regenerate intentionally (after a REVIEWED change, or an aws-cdk-lib bump
 * that changes its own resources) with `UPDATE_GOLDEN=1`.
 */
import assert from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { HostingConstruct } from './hosting_construct.js';
import type { DeployManifest } from '../manifest/types.js';

// Tests run from `dist/constructs`; keep the goldens in the committed source at
// `src/constructs/__golden__` so they are version-controlled and reviewed.
const GOLDEN_DIR = path.join(import.meta.dirname, '..', '..', 'src', 'constructs', '__golden__');

/** The whole template, with content hashes (asset hashes, hashed construct suffixes of assets) normalized. */
const normalizedTemplate = (stack: Stack): string =>
  `${JSON.stringify(Template.fromStack(stack).toJSON(), null, 2).replace(/[a-f0-9]{64}/g, '<hash>')}\n`;

const checkTemplateGolden = (name: string, stack: Stack) => {
  const file = path.join(GOLDEN_DIR, `${name}.template.json`);
  const serialized = normalizedTemplate(stack);
  if (process.env.UPDATE_GOLDEN === '1') {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    fs.writeFileSync(file, serialized);
    return;
  }
  assert.ok(fs.existsSync(file), `Missing golden ${file} — run with UPDATE_GOLDEN=1 to create it.`);
  assert.equal(
    serialized,
    fs.readFileSync(file, 'utf8'),
    `Default CloudFront template changed for '${name}'. If intentional and REVIEWED, regenerate with UPDATE_GOLDEN=1.`,
  );
};

void describe('HostingConstruct — golden (default CloudFront) template', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-golden-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  void it('SPA default (CloudFront → S3) template is unchanged', () => {
    const stack = new Stack(new App(), 'TestStack');
    const manifest: DeployManifest = {
      version: 1,
      compute: {},
      staticAssets: { directory: tmpDir, spaFallback: true },
      routes: [{ pattern: '/*', target: 'static' }],
      buildId: 'golden-spa',
    };
    new HostingConstruct(stack, 'Hosting', { manifest });
    checkTemplateGolden('spa-cloudfront', stack);
  });

  void it('SSR default (CloudFront → S3 + server) template is unchanged', () => {
    const stack = new Stack(new App(), 'TestStack');
    const bundleDir = path.join(tmpDir, 'bundle');
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(path.join(bundleDir, 'index.mjs'), 'export const handler = async () => {};');
    const manifest: DeployManifest = {
      version: 1,
      compute: {
        default: { type: 'handler', bundle: bundleDir, handler: 'index.handler', placement: 'regional', streaming: true },
      },
      staticAssets: { directory: tmpDir },
      routes: [
        { pattern: '/_next/static/*', target: 'static' },
        { pattern: '/*', target: 'default' },
      ],
      buildId: 'golden-ssr',
    };
    new HostingConstruct(stack, 'Hosting', { manifest, skipRegionValidation: true });
    checkTemplateGolden('ssr-cloudfront', stack);
  });
});
