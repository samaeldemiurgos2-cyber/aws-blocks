// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Synth-time validation. Runs `cdk synth` and inspects the CloudFormation
 * template to assert each pattern produced (or *didn't* produce) the
 * expected resources.
 *
 * Pattern 1: external SQS queue + EXTERNAL_QUEUE_URL in the handler's staged config.
 * Pattern 2: the two legacy DynamoDB tables are created by us; neither
 *            KVStore.fromExisting adds a third table (this asserts the bb-kv-store fix).
 * Pattern 3: bb-queue creates its own SQS queue, *_WORK_URL in the handler's staged config.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = join(__dirname, '..');
const SYNTH_DIR = join(APP_ROOT, 'cdk.out');

let template: any;

/** A template resource, as far as the config bucket deployment's markers go. */
interface TemplateResource {
  Type: string;
  Properties?: { SourceMarkers?: Record<string, string | { 'Fn::Join': [string, unknown[]] }>[] };
}

/**
 * The keys `registerConfig()` stages for the handler. They are not Lambda env
 * vars: synth writes them to `blocks-config.json`, uploaded by the
 * `BlocksConfigDeployment` bucket deployment, and stamps only the object's
 * location (`BLOCKS_CONFIG_BUCKET` / `BLOCKS_CONFIG_KEY`) on the handler. The
 * template carries the file's content as the deployment's `SourceMarkers`,
 * with deploy-time values as CloudFormation references.
 */
function stagedConfigKeys(): string[] {
  const resources: TemplateResource[] = Object.values(template.Resources);
  const markers = resources.find(r => r.Type === 'Custom::CDKBucketDeployment' && r.Properties?.SourceMarkers)
    ?.Properties?.SourceMarkers?.[0];
  assert.ok(markers, 'could not find the config bucket deployment');
  const [content] = Object.values(markers);
  assert.ok(content !== undefined, 'the config bucket deployment has no source marker');
  const parts = typeof content === 'string' ? [content] : content['Fn::Join'][1];
  const json = parts.map(part => (typeof part === 'string' ? part : 'deploy-time-value')).join('');
  return Object.keys(JSON.parse(json));
}

describe('extending-blocks-guide synth', () => {
  before(() => {
    execSync('npx cdk synth --quiet', { cwd: APP_ROOT, stdio: 'pipe' });
    const files = readdirSync(SYNTH_DIR).filter(f => f.endsWith('.template.json'));
    assert.ok(files.length > 0, 'no template emitted');
    template = JSON.parse(readFileSync(join(SYNTH_DIR, files[0]), 'utf-8'));
  });

  test('contains the CDK Blocks Lambda handler', () => {
    const lambdas = Object.values(template.Resources).filter(
      (r: any) => r.Type === 'AWS::Lambda::Function'
    );
    assert.ok(lambdas.length >= 1, 'expected at least one Lambda');
  });

  test('exactly two DynamoDB tables (the legacy fixtures; neither fromExisting must add a third)', () => {
    const tables = Object.values(template.Resources).filter(
      (r: any) => r.Type === 'AWS::DynamoDB::Table'
    );
    assert.strictEqual(
      tables.length,
      2,
      `expected 2 tables (legacy-sessions + legacy-users fixtures); got ${tables.length}. ` +
        'If >2, a KVStore.fromExisting is provisioning a redundant table on the CDK side.'
    );
  });

  test('zero CloudFormation custom resources (KVStore.fromExisting must skip the GSI provider)', () => {
    const customs = Object.values(template.Resources).filter(
      (r: any) => r.Type === 'AWS::CloudFormation::CustomResource'
    );
    assert.strictEqual(
      customs.length,
      0,
      `expected 0 custom resources; got ${customs.length}. ` +
        'KVStore.fromExisting must not invoke the GSI manager.'
    );
  });

  test('two SQS queues: external (Pattern 1) + bb-queue work (Pattern 3)', () => {
    const queues = Object.values(template.Resources).filter(
      (r: any) => r.Type === 'AWS::SQS::Queue'
    );
    assert.strictEqual(queues.length, 2, `expected 2 SQS queues; got ${queues.length}`);
  });

  test('handler reads EXTERNAL_QUEUE_URL, BLOCKS_LEGACY_SESSIONS_TABLE and the bb-queue URL from the staged config', () => {
    const handler: any = Object.values(template.Resources).find(
      (r: any) =>
        r.Type === 'AWS::Lambda::Function' &&
        r.Properties?.Environment?.Variables?.NODE_ENV === 'production'
    );
    assert.ok(handler, 'could not find AWS CDK Blocks handler Lambda');
    const envVars = handler.Properties.Environment.Variables;
    assert.ok('BLOCKS_CONFIG_BUCKET' in envVars, 'handler is not pointed at the config bucket');
    assert.ok('BLOCKS_CONFIG_KEY' in envVars, 'handler is not pointed at the config object');
    assert.ok(!('EXTERNAL_QUEUE_URL' in envVars), 'EXTERNAL_QUEUE_URL must use runtime config');

    const keys = stagedConfigKeys();
    assert.ok(keys.includes('EXTERNAL_QUEUE_URL'), `missing EXTERNAL_QUEUE_URL in staged config: ${keys}`);
    assert.ok(
      keys.includes('BLOCKS_LEGACY_SESSIONS_TABLE'),
      `missing BLOCKS_LEGACY_SESSIONS_TABLE in staged config: ${keys}`
    );
    // Pattern 3: bb-queue registers EXTENDING_GUIDE_WORK_URL under its fullId prefix.
    assert.ok(
      keys.some(k => k.endsWith('_WORK_URL')),
      `missing *_WORK_URL in staged config (Pattern 3 custom BB): ${keys}`
    );
  });
});
