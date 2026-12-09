// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Distribution } from 'aws-cdk-lib/aws-cloudfront';
import { cf } from './cf_helpers.js';
import { defineFrontDoor } from './front_door.js';
import { HostingConstruct, type HostingConstructProps } from './hosting_construct.js';
import type { DeployManifest } from '../manifest/types.js';

// The auto-delete resource of the assets bucket must exist before any upload
// writes to it, or a first deploy that fails after the uploads cannot roll
// back ("The bucket you tried to delete is not empty"). These tests assert
// that order in the synthesized template.

type CfnResource = {
  Type: string;
  DependsOn?: string | string[];
  DeletionPolicy?: string;
  Properties?: Record<string, unknown>;
};
type CfnTemplate = { Resources: Record<string, CfnResource> };

let tmpDir: string;

const createStaticDir = (): string => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-rollback-test-'));
  fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(tmpDir, 'app.abcd1234.js'), 'console.log(1)');
  fs.writeFileSync(path.join(tmpDir, 'logo.png'), 'PNG');
  return tmpDir;
};

const spaManifest = (): DeployManifest => ({
  version: 1,
  compute: {},
  staticAssets: { directory: createStaticDir(), immutablePaths: ['*.abcd1234.js'] },
  routes: [{ pattern: '/*', target: 'static' }],
  buildId: 'rollback-1',
});

/** A server-rendered app: its error page is one more upload, made by another handler than the asset uploads. */
const ssrManifest = (): DeployManifest => {
  const staticDir = createStaticDir();
  const bundle = path.join(staticDir, 'bundle');
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, 'index.mjs'), 'export const handler = async () => {};');
  return {
    version: 1,
    compute: {
      default: { type: 'handler', bundle, handler: 'index.handler', placement: 'regional', streaming: true, runtime: 'nodejs24.x' },
    },
    staticAssets: { directory: staticDir, immutablePaths: ['*.abcd1234.js'] },
    routes: [
      { pattern: '/_next/static/*', target: 'static' },
      { pattern: '/*', target: 'default' },
    ],
    buildId: 'rollback-ssr-1',
  };
};

const synth = (props: Partial<HostingConstructProps> = {}): CfnTemplate => {
  const stack = new Stack(new App(), 'TestStack');
  new HostingConstruct(stack, 'Hosting', { manifest: spaManifest(), skipRegionValidation: true, ...props });
  return Template.fromStack(stack).toJSON() as CfnTemplate;
};

/** The logical ids a value names with `Ref`, `Fn::GetAtt` or `Fn::Sub`. */
const named = (value: unknown, ids: Set<string>, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const v of value) named(v, ids, found);
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'Ref' && typeof v === 'string' && ids.has(v)) found.add(v);
      else if (key === 'Fn::GetAtt') {
        const id = Array.isArray(v) ? v[0] : String(v).split('.')[0];
        if (ids.has(id)) found.add(id);
      } else if (key === 'Fn::Sub') {
        for (const [, id] of String(Array.isArray(v) ? v[0] : v).matchAll(/\$\{([A-Za-z0-9]+)[.}]/g)) {
          if (ids.has(id)) found.add(id);
        }
        named(v, ids, found);
      } else named(v, ids, found);
    }
  }
  return found;
};

/** Every resource CloudFormation creates before `id` (and so deletes after it). */
const createdBefore = (tpl: CfnTemplate, id: string): Set<string> => {
  const ids = new Set(Object.keys(tpl.Resources));
  const seen = new Set<string>();
  const queue = [id];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const r = tpl.Resources[next];
    for (const dep of [...named(r.Properties, ids), ...[r.DependsOn ?? []].flat()]) {
      if (!seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  return seen;
};

const idsOfType = (tpl: CfnTemplate, type: string): string[] =>
  Object.keys(tpl.Resources).filter((id) => tpl.Resources[id].Type === type);

const refId = (value: unknown): string | undefined => (value as { Ref?: string } | undefined)?.Ref;
const getAttId = (value: unknown): string | undefined => (value as { 'Fn::GetAtt'?: string[] } | undefined)?.['Fn::GetAtt']?.[0];

/** The assets bucket: the destination of the asset uploads. */
const assetsBucketId = (tpl: CfnTemplate): string => {
  const destinations = new Set(
    idsOfType(tpl, 'Custom::CDKBucketDeployment').map((id) => refId(tpl.Resources[id].Properties?.DestinationBucketName)),
  );
  assert.strictEqual(destinations.size, 1, 'every upload of this app goes to the assets bucket');
  const [id] = destinations;
  assert.ok(id);
  return id;
};

/** The resources that empty `bucketId` when CloudFormation deletes them. */
const emptiers = (tpl: CfnTemplate, bucketId: string): string[] =>
  idsOfType(tpl, 'Custom::S3AutoDeleteObjects').filter((id) => refId(tpl.Resources[id].Properties?.BucketName) === bucketId);

/** The roles of an `AWS::IAM::Policy`, as the logical ids its `Roles` name (directly, or inside an ARN). */
const rolesOf = (tpl: CfnTemplate, policyId: string): Set<string> =>
  named(tpl.Resources[policyId].Properties?.Roles, new Set(idsOfType(tpl, 'AWS::IAM::Role')));

/** The role the handler of a custom resource runs as. */
const handlerRoleId = (tpl: CfnTemplate, customResourceId: string): string => {
  const fn = getAttId(tpl.Resources[customResourceId].Properties?.ServiceToken);
  assert.ok(fn, `${customResourceId} has a Lambda handler`);
  const role = getAttId(tpl.Resources[fn].Properties?.Role);
  assert.ok(role, `${fn} has a role in this stack`);
  return role;
};

/** The one resource that empties the assets bucket, under aws-cdk-lib's logical id. */
const emptierId = (tpl: CfnTemplate): string => {
  const all = emptiers(tpl, assetsBucketId(tpl));
  assert.strictEqual(all.length, 1, `one resource empties the assets bucket, found: ${all.join(', ')}`);
  assert.match(all[0], /HostingBucketAutoDeleteObjectsCustomResource[0-9A-F]{8}$/);
  return all[0];
};

/**
 * The emptier waits for neither the bucket policy nor a distribution, and
 * every upload is created after it. With `roleWaits`, so are the upload
 * handler's role and policy.
 */
const assertBucketIsEmptiedOnRollback = (tpl: CfnTemplate, { roleWaits }: { roleWaits: boolean }): void => {
  const emptier = emptierId(tpl);
  const waitsFor = [...createdBefore(tpl, emptier)].map((id) => tpl.Resources[id].Type).sort();
  for (const late of ['AWS::S3::BucketPolicy', 'AWS::CloudFront::Distribution']) {
    assert.ok(!waitsFor.includes(late), `${emptier} must not wait for a ${late}; it waits for: ${waitsFor.join(', ')}`);
  }

  const uploads = idsOfType(tpl, 'Custom::CDKBucketDeployment');
  assert.ok(uploads.length >= 2, `expected several asset uploads, got ${uploads.length}`);
  for (const upload of uploads) {
    assert.ok(createdBefore(tpl, upload).has(emptier), `upload ${upload} must be created after ${emptier}`);
    const role = handlerRoleId(tpl, upload);
    const policies = idsOfType(tpl, 'AWS::IAM::Policy').filter((id) => rolesOf(tpl, id).has(role));
    assert.ok(policies.length >= 1, `the upload handler's role ${role} has a policy resource`);
    for (const id of [role, ...policies]) {
      assert.strictEqual(
        createdBefore(tpl, id).has(emptier),
        roleWaits,
        `the upload handler's ${tpl.Resources[id].Type} ${id} ${roleWaits ? 'must' : 'must not'} be created after ${emptier}`,
      );
    }
  }
};

void describe('Rollback of a failed first deploy - the assets bucket is emptied', () => {
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  void it('CloudFront door: what empties the bucket exists before the uploads, and needs neither the bucket policy nor the distribution', () => {
    assertBucketIsEmptiedOnRollback(synth(), { roleWaits: true });
  });

  void it('a server-rendered app: the error page upload, made by another handler, waits for it too', () => {
    const tpl = synth({ manifest: ssrManifest() });
    const uploads = idsOfType(tpl, 'Custom::CDKBucketDeployment');
    assert.ok(uploads.some((id) => /ErrorPageDeployment/.test(id)), `expected an error page upload, got ${uploads.join(', ')}`);
    assert.strictEqual(new Set(uploads.map((id) => handlerRoleId(tpl, id))).size, 2, 'two upload handlers, each with its role');
    assertBucketIsEmptiedOnRollback(tpl, { roleWaits: true });
  });

  void it('a door whose distribution waits for the uploads: the same order, without a dependency cycle', () => {
    // As on the stacked door's edge.
    const door = defineFrontDoor({
      service: 'edge',
      build(scope, { origins }) {
        const distribution = new Distribution(scope, 'Edge', { defaultBehavior: { origin: cf.origin(origins.assets) } });
        return { url: `https://${distribution.distributionDomainName}`, cutover: [distribution] };
      },
    });
    const tpl = synth({ frontDoor: { kind: 'custom', door } });
    const [distribution] = idsOfType(tpl, 'AWS::CloudFront::Distribution');
    const before = createdBefore(tpl, distribution);
    for (const upload of idsOfType(tpl, 'Custom::CDKBucketDeployment')) {
      assert.ok(before.has(upload), `the distribution waits for upload ${upload}`);
    }
    assertBucketIsEmptiedOnRollback(tpl, { roleWaits: false });
    // aws-cdk-lib does not reject a circular dependency; CloudFormation does.
    for (const id of Object.keys(tpl.Resources)) {
      assert.ok(!createdBefore(tpl, id).has(id), `${id} waits for itself`);
    }
  });

  void it('the API Gateway door: only the uploads wait, so its first deploy is not slower', () => {
    const stack = new Stack(new App({ context: { sandboxMode: 'true' } }), 'TestStack');
    new HostingConstruct(stack, 'Hosting', { manifest: spaManifest(), frontDoor: { kind: 'apiGateway' } });
    assertBucketIsEmptiedOnRollback(Template.fromStack(stack).toJSON() as CfnTemplate, { roleWaits: false });
  });

  void it('the provider can read and empty the bucket without the bucket policy', () => {
    const tpl = synth();
    const bucket = assetsBucketId(tpl);
    const emptier = emptierId(tpl);
    const providerRole = handlerRoleId(tpl, emptier);
    const access = idsOfType(tpl, 'AWS::IAM::Policy').filter((id) => rolesOf(tpl, id).has(providerRole));
    assert.strictEqual(access.length, 1, 'one policy on the role of the auto-delete provider');
    // The emptier waits for it, so it outlives the emptier on a delete.
    assert.deepStrictEqual([tpl.Resources[emptier].DependsOn ?? []].flat(), access);
    const document = tpl.Resources[access[0]].Properties?.PolicyDocument as
      | { Statement: Array<{ Effect: string; Action: string[]; Resource: unknown }> }
      | undefined;
    assert.ok(document, `${access[0]} has a policy document`);
    const statements = document.Statement;
    const allowedOn = (action: string): unknown[] =>
      statements.filter((s) => s.Effect === 'Allow' && s.Action.includes(action)).map((s) => s.Resource);
    const bucketArn = { 'Fn::GetAtt': [bucket, 'Arn'] };
    const objectsArn = { 'Fn::Join': ['', [bucketArn, '/*']] };
    // What aws-cdk-lib's handler calls on a delete.
    assert.deepStrictEqual(allowedOn('s3:GetBucketTagging'), [bucketArn]);
    assert.deepStrictEqual(allowedOn('s3:ListBucketVersions'), [bucketArn]);
    assert.deepStrictEqual(allowedOn('s3:DeleteObject'), [objectsArn]);
    assert.deepStrictEqual(allowedOn('s3:DeleteObjectVersion'), [objectsArn]);
  });

  void it('the bucket policy is deleted before the bucket is emptied, never at the same time', () => {
    const tpl = synth();
    const bucket = assetsBucketId(tpl);
    const [policy] = idsOfType(tpl, 'AWS::S3::BucketPolicy').filter((id) => refId(tpl.Resources[id].Properties?.Bucket) === bucket);
    assert.ok(createdBefore(tpl, policy).has(emptierId(tpl)), `${policy} must be created after the emptier`);
  });

  void it('retainOnDelete: the bucket is kept, so nothing empties it and no upload waits for anything new', () => {
    const tpl = synth({ storage: { retainOnDelete: true } });
    const bucket = assetsBucketId(tpl);
    assert.strictEqual(tpl.Resources[bucket].DeletionPolicy, 'Retain');
    assert.deepStrictEqual(emptiers(tpl, bucket), []);
    assert.deepStrictEqual(idsOfType(tpl, 'Custom::S3AutoDeleteObjects').filter((id) => /HostingBucket/.test(id)), []);
  });
});
