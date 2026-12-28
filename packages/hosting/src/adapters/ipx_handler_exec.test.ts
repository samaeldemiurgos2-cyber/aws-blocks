// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Executes the GENERATED image-optimization handler (IPX_LAMBDA_HANDLER_SOURCE)
 * rather than string-matching it. The handler is written to a temp dir next to
 * stub `ipx` and `@aws-sdk/client-s3` modules:
 *
 * - the S3 stub serves whatever bytes a case sets, and records the calls and the bodies opened and read;
 * - the `ipx` stub calls the configured storage's `getMeta`, then `getData` (as IPX does), and maps
 *   ANY thrown storage error to a 500 — deliberately the worst case, so these tests
 *   prove the SVG 415 comes from the handler itself and does not depend on how IPX
 *   surfaces a storage error.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IPX_LAMBDA_HANDLER_SOURCE } from './ipx_lambda_template.js';

type LambdaResult = { statusCode: number; headers: Record<string, string>; body: string };
type Handler = (event: unknown) => Promise<LambdaResult>;
type Control = {
  s3Bytes: Uint8Array;
  remoteBytes: Uint8Array;
  outputType: string;
  lastPath?: string;
  lastAccept?: string | null;
  s3Missing?: boolean;
  s3LastModified: Date;
  s3Calls: string[];
  bodiesOpened: number;
  bodiesRead: number;
  lastMeta?: { mtime?: number; size?: number };
};

const SVG = new TextEncoder().encode('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let dir: string;
let control: Control;

const STUB_CONTROL =
  'export const control = { s3Bytes: new Uint8Array(), s3LastModified: new Date(0), s3Calls: [], bodiesOpened: 0, bodiesRead: 0, remoteBytes: new Uint8Array(), outputType: "image/png" };\n';

const STUB_IPX = `import { control } from '../../control.mjs';
export const createIPX = (opts) => opts;
export const ipxHttpStorage = () => ({ name: 'http', getMeta: async () => ({}), getData: async () => control.remoteBytes });
export const createIPXWebServer = (ipx) => async (req) => {
  const url = new URL(req.url);
  control.lastPath = url.pathname;
  control.lastAccept = req.headers.get('accept');
  const rest = url.pathname.replace(/^\\/+/, '');
  const id = decodeURIComponent(rest.slice(rest.indexOf('/') + 1));
  const storage = /^https?:/.test(id) ? ipx.httpStorage : ipx.storage;
  const key = id.startsWith('http') ? id : '/' + id.replace(/^\\/+/, '');
  // As ipx@3.1.1: a storage that returns no meta or no data is IPX_RESOURCE_NOT_FOUND (404).
  const notFound = () => new Response('{"error":"IPX_RESOURCE_NOT_FOUND"}', { status: 404, headers: { 'content-type': 'application/json' } });
  try {
    const meta = await storage.getMeta(key);
    control.lastMeta = meta;
    if (!meta) return notFound();
    const headers = { 'content-type': control.outputType };
    if (meta.mtime) {
      headers['last-modified'] = new Date(meta.mtime).toUTCString();
      const since = req.headers.get('if-modified-since');
      if (since && new Date(since) >= new Date(meta.mtime)) return new Response(null, { status: 304, headers });
    }
    const data = await storage.getData(key);
    if (!data) return notFound();
    return new Response(data, { status: 200, headers });
  } catch {
    return new Response('{"error":"ipx internal"}', { status: 500, headers: { 'content-type': 'application/json' } });
  }
};
`;

const STUB_S3 = `import { control } from '../../../control.mjs';
export class GetObjectCommand { constructor(input) { this.input = input; } }
export class HeadObjectCommand { constructor(input) { this.input = input; } }
export class S3Client {
  async send(command) {
    const head = command instanceof HeadObjectCommand;
    control.s3Calls.push((head ? 'HEAD ' : 'GET ') + command.input.Key);
    // S3 answers a HEAD without a body, so the SDK has no error code to read and names the error after the status.
    if (control.s3Missing) throw Object.assign(new Error('The specified key does not exist.'), { name: head ? 'NotFound' : 'NoSuchKey' });
    const meta = { LastModified: control.s3LastModified, ContentLength: control.s3Bytes.length };
    if (head) return meta;
    control.bodiesOpened++;
    return { ...meta, Body: { transformToByteArray: async () => { control.bodiesRead++; return control.s3Bytes; } } };
  }
}
`;

function writePkg(name: string, source: string): void {
  const pkgDir = path.join(dir, 'node_modules', ...name.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.mjs' }));
  fs.writeFileSync(path.join(pkgDir, 'index.mjs'), source);
}

let importCount = 0;
/** Import a fresh copy of the generated handler; env is read at module load. */
async function loadHandler(env: Record<string, string | undefined>): Promise<Handler> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    const mod: { handler: Handler } = await import(`${pathToFileURL(path.join(dir, 'index.mjs')).href}?v=${++importCount}`);
    return mod.handler;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const BASE_ENV = { BUCKET_NAME: 'assets', BUCKET_REGION: 'us-west-2', IMAGE_ALLOWED_HOSTNAMES: 'cdn.example.com' };
const event = (source: string) => ({
  version: '2.0',
  rawPath: `/_ipx/_/${source.startsWith('http') ? encodeURIComponent(source) : source}`,
  rawQueryString: '',
  headers: {},
  requestContext: { http: { method: 'GET' } },
});

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipx-handler-'));
  fs.writeFileSync(path.join(dir, 'control.mjs'), STUB_CONTROL);
  writePkg('ipx', STUB_IPX);
  writePkg('@aws-sdk/client-s3', STUB_S3);
  fs.writeFileSync(path.join(dir, 'index.mjs'), IPX_LAMBDA_HANDLER_SOURCE);
  const mod: { control: Control } = await import(pathToFileURL(path.join(dir, 'control.mjs')).href);
  control = mod.control;
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

void describe('generated IPX handler — SVG gate (executed, not string-matched)', () => {
  const silenced = <T>(fn: () => Promise<T>): Promise<T> => {
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = () => true;
    return fn().finally(() => { process.stderr.write = write; });
  };

  void it('rejects SVG bytes from the S3 originals bucket with 415, even though ipx maps the error to 500', async () => {
    const handler = await loadHandler(BASE_ENV);
    control.s3Bytes = SVG;
    control.outputType = 'image/png';
    const res = await silenced(() => handler(event('logo')));
    assert.strictEqual(res.statusCode, 415);
    assert.match(res.body, /SVG sources are not permitted/);
  });

  void it('rejects SVG bytes from an allowlisted remote host (httpStorage) with 415', async () => {
    const handler = await loadHandler(BASE_ENV);
    control.remoteBytes = SVG;
    const res = await silenced(() => handler(event('https://cdn.example.com/logo.png')));
    assert.strictEqual(res.statusCode, 415);
  });

  void it('backstop: refuses image/svg+xml OUTPUT even when the input bytes passed the sniff', async () => {
    const handler = await loadHandler(BASE_ENV);
    control.s3Bytes = PNG;
    control.outputType = 'image/svg+xml';
    const res = await silenced(() => handler(event('logo')));
    assert.strictEqual(res.statusCode, 415);
  });

  void it('returns 404, not 500, when the source image is missing from S3', async () => {
    const handler = await loadHandler(BASE_ENV);
    control.s3Missing = true;
    try {
      const res = await silenced(() => handler(event('missing.png')));
      assert.strictEqual(res.statusCode, 404);
    } finally {
      control.s3Missing = false;
    }
  });

  void it('serves a raster image normally', async () => {
    const handler = await loadHandler(BASE_ENV);
    control.s3Bytes = PNG;
    control.outputType = 'image/png';
    const res = await silenced(() => handler(event('pic')));
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['content-type'], 'image/png');
  });

  void it('serves SVG when the user opted in (IMAGE_ALLOW_SVG=true)', async () => {
    const handler = await loadHandler({ ...BASE_ENV, IMAGE_ALLOW_SVG: 'true' });
    control.s3Bytes = SVG;
    control.outputType = 'image/svg+xml';
    const res = await silenced(() => handler(event('logo')));
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['content-type'], 'image/svg+xml');
  });
});

void describe('generated IPX handler — S3 reads (executed)', () => {
  const T1 = new Date('2026-01-01T00:00:00Z');
  const T2 = new Date('2026-01-02T00:00:00Z');
  const load = async (): Promise<Handler> => {
    const handler = await loadHandler({ ...BASE_ENV, BUCKET_KEY_PREFIX: 'builds/b1' });
    control.s3Bytes = PNG;
    control.s3LastModified = T1;
    control.outputType = 'image/png';
    control.s3Calls = [];
    control.bodiesOpened = 0;
    control.bodiesRead = 0;
    return async (request) => {
      const res = await handler(request);
      // An unread body keeps its S3 connection open; the SDK allows 50, then every request waits.
      assert.strictEqual(control.bodiesRead, control.bodiesOpened, 'every S3 body handed out is read');
      return res;
    };
  };

  void it('downloads the original once: the metadata comes from a HEAD', async () => {
    const handler = await load();
    const res = await handler(event('pic.png'));
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(control.s3Calls, ['HEAD builds/b1/pic.png', 'GET builds/b1/pic.png']);
    assert.deepStrictEqual(control.lastMeta, { mtime: T1.getTime(), size: PNG.length });
  });

  void it('returns 404 for a missing original without downloading it', async () => {
    const handler = await load();
    control.s3Missing = true;
    try {
      const res = await handler(event('missing.png'));
      assert.strictEqual(res.statusCode, 404);
      assert.deepStrictEqual(control.s3Calls, ['HEAD builds/b1/missing.png']);
    } finally {
      control.s3Missing = false;
    }
  });

  void it('serves a changed original to a client that revalidates its old copy', async () => {
    const handler = await load();
    const revalidate = { ...event('pic.png'), headers: { 'if-modified-since': T1.toUTCString() } };
    assert.strictEqual((await handler(revalidate)).statusCode, 304);
    assert.deepStrictEqual(control.s3Calls, ['HEAD builds/b1/pic.png']);

    const changed = new Uint8Array([...PNG, 1, 2, 3]);
    control.s3Bytes = changed;
    control.s3LastModified = T2;
    const res = await handler(revalidate);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['last-modified'], T2.toUTCString());
    assert.deepStrictEqual(new Uint8Array(Buffer.from(res.body, 'base64')), changed);
  });
});

void describe('generated IPX handler — the app base path (executed)', () => {
  const at = (rawPath: string) => ({ version: '2.0', rawPath, rawQueryString: '', headers: {}, requestContext: { http: { method: 'GET' } } });
  const reached = async (env: Record<string, string | undefined>, rawPath: string): Promise<string | undefined> => {
    const handler = await loadHandler({ ...BASE_ENV, ...env });
    control.s3Bytes = PNG;
    control.outputType = 'image/png';
    control.lastPath = undefined;
    const res = await handler(at(rawPath));
    assert.strictEqual(res.statusCode, 200, rawPath);
    return control.lastPath;
  };

  // Behind the ALB and API Gateway doors the full path arrives; behind the
  // CloudFront door the router has already stripped the base path.
  void it('strips the base path and the IPX prefix, with or without the base path in front', async () => {
    assert.strictEqual(await reached({ IPX_APP_BASE_URL: '/myapp' }, '/myapp/_ipx/s_64x64/pic.png'), '/s_64x64/pic.png');
    assert.strictEqual(await reached({ IPX_APP_BASE_URL: '/myapp' }, '/_ipx/s_64x64/pic.png'), '/s_64x64/pic.png');
  });

  void it('with a custom IPX base URL too', async () => {
    assert.strictEqual(
      await reached({ IPX_APP_BASE_URL: '/myapp', IPX_BASE_URL: '/img-cdn' }, '/myapp/img-cdn/w_100/pic.png'),
      '/w_100/pic.png',
    );
  });

  void it('without a base path, only the IPX prefix is stripped', async () => {
    assert.strictEqual(await reached({ IPX_APP_BASE_URL: undefined }, '/_ipx/s_64x64/pic.png'), '/s_64x64/pic.png');
  });
});


void describe('generated IPX handler — the Accept value IPX negotiates on (executed)', () => {
  // IPX picks the output format from Accept. The CloudFront door keys the image
  // cache on the complete Accept value (all fields), so IPX must see that same
  // value, not only the last field.
  const v1 = (headers: Record<string, string>, multiValueHeaders?: Record<string, string[]>) => ({
    resource: '/{proxy+}',
    path: '/_ipx/_/pic.png',
    httpMethod: 'GET',
    headers,
    ...(multiValueHeaders ? { multiValueHeaders } : {}),
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
  });
  const acceptSeen = async (event: unknown): Promise<string | null | undefined> => {
    const handler = await loadHandler(BASE_ENV);
    control.s3Bytes = PNG;
    control.outputType = 'image/png';
    control.lastAccept = undefined;
    const res = await handler(event);
    assert.strictEqual(res.statusCode, 200);
    return control.lastAccept;
  };

  void it('joins repeated Accept fields of an API Gateway REST event, in order', async () => {
    const accept = await acceptSeen(
      v1({ Accept: 'image/png;q=0.5' }, { Accept: ['image/webp', 'image/png;q=0.5'] }),
    );
    assert.strictEqual(accept, 'image/webp,image/png;q=0.5');
  });

  void it('passes a single Accept field through unchanged', async () => {
    const accept = await acceptSeen(
      v1({ accept: 'image/webp,image/png;q=0.5' }, { accept: ['image/webp,image/png;q=0.5'] }),
    );
    assert.strictEqual(accept, 'image/webp,image/png;q=0.5');
    assert.strictEqual(await acceptSeen(v1({ accept: 'image/avif,*/*' })), 'image/avif,*/*');
  });
});
