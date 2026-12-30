// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function getAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  // TOCTOU: brief window between closing this probe and the dev server binding
  // the port; port: 0 would require the dev server to expose its assigned port.
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

/** True when this host can bind the IPv6 loopback address `::1`. */
async function hasIpv6Loopback(): Promise<boolean> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '::1', resolve);
    });
  } catch {
    return false;
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return true;
}

describe('dev-server RPC integration', () => {
  let devProcess: ChildProcess | null = null;
  let tempDir = '';
  let output = { stdout: '', stderr: '' };

  beforeEach(() => {
    devProcess = null;
    output = { stdout: '', stderr: '' };
    tempDir = join(tmpdir(), `dev-rpc-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(tempDir, 'backend.ts'), `
export const testApi = {
  pingVoid: async () => undefined,
};
`);
  });

  function startDevProcess(port: number, options: { frontendPort?: number; env?: NodeJS.ProcessEnv } = {}) {
    writeFileSync(join(tempDir, 'run-dev.ts'), `
import { startDevServer } from ${JSON.stringify(join(__dirname, 'dev-server.js'))};
startDevServer(${JSON.stringify({
      backendPath: join(tempDir, 'backend.ts'),
      port,
      frontendPort: options.frontendPort,
      frontendCommand: options.frontendPort === undefined
        ? undefined : `'${process.execPath.replace(/'/g, "'\\''")}' frontend.mjs`,
      typegen: false,
    })});
`);
    const tsxBin = join(__dirname, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
    devProcess = spawn(tsxBin, [join(tempDir, 'run-dev.ts')], {
      cwd: tempDir,
      env: {
        ...process.env,
        CDK_DISABLE_CLI_TELEMETRY: '1',
        BLOCKS_DEV_QUIET: '1',
        ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Return a live object so assertions see output received after startup.
    const processOutput = output;
    devProcess.stdout?.on('data', chunk => { processOutput.stdout += chunk.toString(); });
    devProcess.stderr?.on('data', chunk => { processOutput.stderr += chunk.toString(); });
    return processOutput;
  }

  async function fetchWhenReady(
    url: string,
    init: RequestInit = {},
    isReady?: (response: Response) => Promise<boolean>,
  ): Promise<Response> {
    const deadline = Date.now() + 15_000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(url, { ...init, signal: AbortSignal.timeout(1_000) });
        // Ordinary requests return any HTTP status with their body untouched.
        // Only frontend startup needs to wait for a specific readiness response.
        if (!isReady || await isReady(response)) return response;
        if (!response.bodyUsed) await response.arrayBuffer();
      } catch (error) {
        lastError = error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`Dev server did not become ready at ${url}: ${String(lastError)}\nstdout: ${output.stdout}\nstderr: ${output.stderr}`);
  }

  afterEach(async () => {
    if (devProcess && devProcess.exitCode === null) {
      devProcess.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          devProcess?.kill('SIGKILL');
          resolve();
        }, 2_000);
        devProcess?.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('reuses frontend upstream connections for sequential asset requests', async (t) => {
    const [port, frontendPort] = await Promise.all([getAvailablePort(), getAvailablePort()]);
    // Count only sockets serving assets; startup/readiness connections do not
    // contribute to the regression's bounded upstream connection budget.
    writeFileSync(join(tempDir, 'frontend.mjs'), `
import { createServer } from 'node:http';
const socketIds = new WeakMap();
let nextSocketId = 0;
createServer((request, response) => {
  if (request.url === '/ready') {
    response.end('ready');
    return;
  }
  if (request.url !== '/asset.js') {
    response.writeHead(404).end();
    return;
  }
  let socketId = socketIds.get(request.socket);
  if (socketId === undefined) {
    socketId = ++nextSocketId;
    socketIds.set(request.socket, socketId);
  }
  response.writeHead(200, { 'Content-Type': 'text/javascript', 'X-Upstream-Socket': String(socketId) });
  response.end('export const asset = true;');
}).listen(${frontendPort});
`);
    startDevProcess(port, { frontendPort, env: { BLOCKS_API_URL: '' } });
    await fetchWhenReady(`http://127.0.0.1:${port}/ready`, {}, async response =>
      response.status === 200 && await response.text() === 'ready');

    const socketIds = new Set<string>();
    for (let request = 1; request <= 24; request++) {
      const response = await fetch(`http://127.0.0.1:${port}/asset.js`, { signal: AbortSignal.timeout(2_000) });
      const body = await response.text();
      assert.strictEqual(response.status, 200);
      assert.strictEqual(body, 'export const asset = true;');
      const socketId = response.headers.get('x-upstream-socket');
      assert.ok(socketId && /^\d+$/.test(socketId), `Missing upstream socket identity on asset request ${request}`);
      socketIds.add(socketId);
      assert.ok(socketIds.size <= 4,
        `${request} sequential asset requests opened ${socketIds.size} upstream sockets; expected at most 4 (IDs: ${[...socketIds].join(', ')})`);
    }
    t.diagnostic(`24 sequential asset requests used ${socketIds.size} upstream sockets`);
  });

  it('proxies pages and WebSocket upgrades to a frontend that listens only on ::1', async (t) => {
    if (!(await hasIpv6Loopback())) {
      t.skip('host has no IPv6 loopback (::1)');
      return;
    }
    const [port, frontendPort] = await Promise.all([getAvailablePort(), getAvailablePort()]);
    writeFileSync(join(tempDir, 'frontend.mjs'), `
import { createServer } from 'node:http';
createServer((request, response) => response.end('frontend'))
  .on('upgrade', (request, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n');
  })
  .listen(${frontendPort}, '::1');
`);
    startDevProcess(port, { frontendPort, env: { BLOCKS_API_URL: '' } });
    await fetchWhenReady(`http://127.0.0.1:${port}/`, {}, async response =>
      response.status === 200 && await response.text() === 'frontend');

    const upgradeStatus = await new Promise<number | undefined>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: '/hmr', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } })
        .once('upgrade', (response, socket) => {
          socket.destroy();
          resolve(response.statusCode);
        })
        .once('response', (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .once('error', reject)
        .end();
    });
    assert.strictEqual(upgradeStatus, 101);
  });

  it('reaches a 127.0.0.1 frontend when backend code blocks the process during the dial', async () => {
    const [port, frontendPort] = await Promise.all([getAvailablePort(), getAvailablePort()]);
    // `Connection: close` makes every page request dial the frontend again.
    writeFileSync(join(tempDir, 'frontend.mjs'), `
import { createServer } from 'node:http';
createServer((request, response) => response.setHeader('Connection', 'close').end('frontend'))
  .listen(${frontendPort}, '127.0.0.1');
`);
    // `net.client.socket` fires in the tick that dials, and `setImmediate` runs before Node polls
    // for the connect event, so the block always falls between the two.
    writeFileSync(join(tempDir, 'backend.ts'), `
import { subscribe } from 'node:diagnostics_channel';
const block = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); };
export const testApi = {
  blockOnDial: async () => { subscribe('net.client.socket', () => { setImmediate(block); }); },
};
`);
    startDevProcess(port, { frontendPort, env: { BLOCKS_API_URL: '' } });
    await fetchWhenReady(`http://127.0.0.1:${port}/`, {}, async response =>
      response.status === 200 && await response.text() === 'frontend');
    const armed = await fetch(`http://127.0.0.1:${port}/cdk-blocks/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'testApi.blockOnDial', params: [], id: 1 }),
    });
    assert.strictEqual(armed.status, 200);
    await armed.arrayBuffer();

    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.deepStrictEqual([response.status, await response.text()], [200, 'frontend']);
  });

  it('returns success for a void handler in verbose mode', async () => {
    const port = await getAvailablePort();
    // Empty is falsy, keeping verbose logging on even if the parent sets quiet mode.
    const output = startDevProcess(port, { env: { BLOCKS_DEV_QUIET: '' } });

    const response = await fetchWhenReady(`http://127.0.0.1:${port}/cdk-blocks/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'testApi.pingVoid', params: [], id: 1 }),
    });
    assert.strictEqual(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    assert.strictEqual(payload.jsonrpc, '2.0');
    assert.strictEqual(payload.id, 1);
    assert.ok(!('error' in payload), `Unexpected RPC error: ${JSON.stringify(payload.error)}`);
    assert.strictEqual(payload.result, null, 'a void handler answers "result": null');

    const logDeadline = Date.now() + 1_000;
    while (!output.stdout.includes('[rpc-ok] testApi.pingVoid') && Date.now() < logDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(output.stdout.includes('[rpc-ok] testApi.pingVoid'), `Missing verbose success log. stdout: ${output.stdout}`);
    assert.ok(!output.stdout.includes('[rpc-err]'), `Unexpected RPC error log. stdout: ${output.stdout}`);
  });

  it('returns a JSON usage hint (not an empty body) for a GET on the API path', async () => {
    const port = await getAvailablePort();
    startDevProcess(port);

    // A GET on the API path (e.g. opening it in a browser) hits the API handler
    // but not the POST branch — the exact case that used to return an empty 404.
    const response = await fetchWhenReady(`http://127.0.0.1:${port}/cdk-blocks/api`, { method: 'GET' });
    assert.strictEqual(response.status, 404);
    assert.strictEqual(response.headers.get('content-type'), 'application/json');
    const payload = await response.json() as { error?: string; expected?: { method?: string; path?: string } };
    assert.match(payload.error ?? '', /POST/, `404 body should hint at the POST requirement: ${JSON.stringify(payload)}`);
    assert.strictEqual(payload.expected?.method, 'POST');
    assert.strictEqual(payload.expected?.path, '/cdk-blocks/api');
  });

  it('serves the per-namespace RPC path and points a wrong-method hint at it', async () => {
    const port = await getAvailablePort();
    tempDir = join(tmpdir(), `dev-ns-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(tempDir, 'backend.ts'), `
export const testApi = {
  ping: async () => 'pong',
};
`);
    writeFileSync(join(tempDir, 'preload.mjs'), `
if (!process.loadEnvFile) {
  process.loadEnvFile = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
}
`);
    writeFileSync(join(tempDir, 'run-dev.ts'), `
import { startDevServer } from '${join(__dirname, 'dev-server.js').replace(/\\/g, '/')}';
startDevServer({ backendPath: '${join(tempDir, 'backend.ts').replace(/\\/g, '/')}', port: ${port} });
`);

    const tsxBin = join(__dirname, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
    devProcess = spawn(tsxBin, ['--import', join(tempDir, 'preload.mjs'), join(tempDir, 'run-dev.ts')], {
      cwd: tempDir,
      env: { ...process.env, CDK_DISABLE_CLI_TELEMETRY: '1', BLOCKS_DEV_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    devProcess.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    devProcess.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    // The typed client POSTs to /cdk-blocks/api/{namespace}.
    const nsUrl = `http://127.0.0.1:${port}/cdk-blocks/api/testApi`;
    const deadline = Date.now() + 15_000;
    let response: Response | undefined;
    let lastError: unknown;
    while (!response && Date.now() < deadline) {
      try {
        response = await fetch(nsUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'testApi.ping', params: [], id: 7 }),
        });
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    assert.ok(response, `Dev server did not respond: ${String(lastError)}\nstdout: ${stdout}\nstderr: ${stderr}`);
    assert.strictEqual(response.status, 200);
    const payload = await response.json() as { result?: unknown; id?: unknown };
    assert.strictEqual(payload.result, 'pong');
    assert.strictEqual(payload.id, 7);

    // A path that names a different namespace than the body is rejected — the
    // same check the Lambda handler applies, so local dev can't drift from it.
    const mismatch = await fetch(nsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'otherApi.ping', params: [], id: 8 }),
    });
    assert.strictEqual(mismatch.status, 200);
    const mismatchBody = await mismatch.json() as { error?: { code?: number; data?: { name?: string } }; id?: unknown };
    assert.strictEqual(mismatchBody.error?.code, -32600);
    assert.strictEqual(mismatchBody.error?.data?.name, 'InvalidRequest');
    assert.strictEqual(mismatchBody.id, 8);

    // A GET on that path gets the usage hint pointing at the path itself.
    const hint = await fetch(nsUrl, { method: 'GET' });
    assert.strictEqual(hint.status, 404);
    const hintBody = await hint.json() as { expected?: { method?: string; path?: string } };
    assert.strictEqual(hintBody.expected?.method, 'POST');
    assert.strictEqual(hintBody.expected?.path, '/cdk-blocks/api/testApi');
  });

  it('sanitizes an uncaught RawRoute exception to a generic 500 while preserving a handler-set header', async () => {
    const port = await getAvailablePort();
    // A RawRoute whose handler sets a CORS header on ctx.response and THEN throws
    // a raw driver/SDK-style error carrying identifying text. The error path must
    // (a) collapse to a generic 500 { error: 'Internal error' } with no leaked
    // name/message, and (b) still emit the handler-set header — matching the
    // production lambda-handler error path, which reuses responseHeaders.
    writeFileSync(join(tempDir, 'backend.ts'), `
import { RawRoute } from '${join(__dirname, '..', 'index.js').replace(/\\\\/g, '/')}';
new RawRoute({ id: 'test' }, 'boom', {
  method: 'GET',
  path: '/boom',
  handler: async (ctx) => {
    ctx.response.headers.set('Access-Control-Allow-Origin', 'https://app.example.com');
    const err = new Error('connect ECONNREFUSED 10.0.0.5:5432 secret-cluster.internal');
    err.name = 'SequelizeConnectionRefusedError';
    throw err;
  },
});
export const testApi = { pingVoid: async () => undefined };
`);
    // Quiet mode: the sanitized error path must NOT spam the full error+stack to
    // stderr when BLOCKS_DEV_QUIET is set (it gates logging like the RPC catch).
    const output = startDevProcess(port);

    const response = await fetchWhenReady(`http://127.0.0.1:${port}/boom`, { method: 'GET' });
    assert.strictEqual(response.status, 500);
    assert.strictEqual(response.headers.get('content-type'), 'application/json');
    // The handler-set CORS header survives the error response.
    assert.strictEqual(response.headers.get('access-control-allow-origin'), 'https://app.example.com');

    const raw = await response.text();
    const payload = JSON.parse(raw) as { error?: string; name?: string };
    assert.strictEqual(payload.error, 'Internal error');
    // No raw driver name/message/host leaks anywhere in the serialized body.
    assert.ok(!raw.includes('ECONNREFUSED'), `Leaked raw driver message: ${raw}`);
    assert.ok(!raw.includes('secret-cluster.internal'), `Leaked raw host: ${raw}`);
    assert.ok(!raw.includes('SequelizeConnectionRefusedError'), `Leaked raw error name: ${raw}`);

    // Quiet mode suppresses the error log and never leaks the raw text to stderr.
    const logDeadline = Date.now() + 500;
    while (Date.now() < logDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(!output.stderr.includes('ECONNREFUSED'), `Quiet mode leaked raw text to stderr: ${output.stderr}`);
    assert.ok(!output.stderr.includes('RawRoute Error'), `Quiet mode should suppress the RawRoute error log: ${output.stderr}`);
  });

  it('decodes multi-byte UTF-8 bodies split across request chunks intact (RPC and RawRoute)', async () => {
    const port = await getAvailablePort();
    writeFileSync(join(tempDir, 'backend.ts'), `
import { RawRoute } from '${join(__dirname, '..', 'index.js').replace(/\\\\/g, '/')}';
new RawRoute({ id: 'test' }, 'echo', {
  method: 'POST',
  path: '/echo',
  handler: async (ctx) => { ctx.response.send({ text: await ctx.request.text() }); },
});
export const testApi = { echo: async (msg: string) => msg };
`);
    startDevProcess(port);

    const rpcUrl = `http://127.0.0.1:${port}/cdk-blocks/api`;
    const rpcEcho = (msg: string) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'testApi.echo', params: [msg], id: 1 }),
    });
    await (await fetchWhenReady(rpcUrl, rpcEcho('ready'))).arrayBuffer();

    // ~600 KB of 3-byte characters: far beyond one ~64 KiB socket chunk, so
    // some characters straddle chunk boundaries.
    const text = '日'.repeat(200_000);
    const rpc = await fetch(rpcUrl, rpcEcho(text));
    const rpcPayload = await rpc.json() as { result?: string };
    assert.strictEqual(rpcPayload.result?.length, text.length);
    assert.ok(rpcPayload.result === text, 'RPC body was corrupted');

    const raw = await fetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: text });
    const rawPayload = await raw.json() as { text: string };
    assert.strictEqual(rawPayload.text.length, text.length);
    assert.ok(rawPayload.text === text, 'RawRoute body was corrupted');
  });

  it('writes a RawRoute byte response unchanged, as application/octet-stream unless the handler sets a type', async () => {
    const port = await getAvailablePort();
    writeFileSync(join(tempDir, 'backend.ts'), `
import { RawRoute } from '${join(__dirname, '..', 'index.js').replace(/\\\\/g, '/')}';
new RawRoute({ id: 'test' }, 'bytes', {
  method: 'GET',
  path: '/bytes',
  binary: true,
  handler: async (ctx) => { ctx.response.send(new Uint8Array([0x00, 0xff, 0x10, 0x80])); },
});
new RawRoute({ id: 'test' }, 'png', {
  method: 'GET',
  path: '/png',
  binary: true,
  handler: async (ctx) => {
    ctx.response.headers.set('Content-Type', 'image/png');
    ctx.response.send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  },
});
export const testApi = { pingVoid: async () => undefined };
`);
    startDevProcess(port);

    const bytes = await fetchWhenReady(`http://127.0.0.1:${port}/bytes`, { method: 'GET' });
    assert.strictEqual(bytes.status, 200);
    assert.strictEqual(bytes.headers.get('content-type'), 'application/octet-stream');
    assert.deepStrictEqual([...new Uint8Array(await bytes.arrayBuffer())], [0x00, 0xff, 0x10, 0x80]);

    const png = await fetch(`http://127.0.0.1:${port}/png`);
    assert.strictEqual(png.headers.get('content-type'), 'image/png');
    assert.deepStrictEqual([...new Uint8Array(await png.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
  });

  it('delivers only cookie deletions on an RPC error response; an error without cookies is unchanged', async () => {
    const port = await getAvailablePort();
    tempDir = join(tmpdir(), `dev-rpc-err-cookie-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    const errorsModule = join(__dirname, '..', 'errors.js').replace(/\\/g, '/');
    // A method that clears the session cookie and then throws 401 (the
    // `requireAuth`-on-a-deleted-user case), and one that throws with no cookies.
    writeFileSync(join(tempDir, 'backend.ts'), `
import { ApiError } from '${errorsModule}';
export const testApi = (ctx: any) => ({
  clearThenThrow: async () => {
    ctx.response.headers.set('set-cookie', 'session=; Path=/; HttpOnly; Max-Age=0');
    ctx.response.headers.set('x-not-forwarded', 'yes');
    throw new ApiError('Authentication required', 401, { name: 'NotAuthenticated' });
  },
  plainThrow: async () => {
    throw new ApiError('Conflict', 409, { name: 'AlreadyExists' });
  },
  // Sign in, then a post-sign-in check rejects the user: no live session may leak.
  signInThenThrow: async () => {
    ctx.response.headers.set('set-cookie', 'session=s3cr3t; Path=/; HttpOnly; Max-Age=3600');
    throw new ApiError('forbidden', 403, { name: 'Forbidden' });
  },
  liveAndClearThenThrow: async () => {
    ctx.response.headers.append('set-cookie', 'session=s3cr3t; Path=/; HttpOnly; Max-Age=3600');
    ctx.response.headers.append('set-cookie', 'bridge=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    throw new ApiError('forbidden', 403, { name: 'Forbidden' });
  },
  signInOk: async () => {
    ctx.response.headers.set('set-cookie', 'session=s3cr3t; Path=/; HttpOnly; Max-Age=3600');
    return 'ok';
  },
  // Two cookies on one success response (bb-auth: session via set(), bridge via append()).
  twoCookiesOk: async () => {
    ctx.response.headers.set('set-cookie', 'session=abc; Path=/; HttpOnly; Secure; SameSite=Lax');
    ctx.response.headers.append('set-cookie', 'bridge=xyz; Path=/; Max-Age=300; HttpOnly; Secure');
    return 'ok';
  },
});
`);
    writeFileSync(join(tempDir, 'preload.mjs'), `
if (!process.loadEnvFile) {
  process.loadEnvFile = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
}
`);
    writeFileSync(join(tempDir, 'run-dev.ts'), `
import { startDevServer } from '${join(__dirname, 'dev-server.js').replace(/\\/g, '/')}';
startDevServer({ backendPath: '${join(tempDir, 'backend.ts').replace(/\\/g, '/')}', port: ${port} });
`);

    const tsxBin = join(__dirname, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
    devProcess = spawn(tsxBin, ['--import', join(tempDir, 'preload.mjs'), join(tempDir, 'run-dev.ts')], {
      cwd: tempDir,
      env: { ...process.env, CDK_DISABLE_CLI_TELEMETRY: '1', BLOCKS_DEV_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    devProcess.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    devProcess.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    const call = (method: string) => fetch(`http://127.0.0.1:${port}/cdk-blocks/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: `testApi.${method}`, params: [], id: 1 }),
    });

    const deadline = Date.now() + 15_000;
    let response: Response | undefined;
    let lastError: unknown;
    while (!response && Date.now() < deadline) {
      try {
        response = await call('clearThenThrow');
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    assert.ok(response, `Dev server did not respond: ${String(lastError)}\nstdout: ${stdout}\nstderr: ${stderr}`);
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(response.headers.getSetCookie(), ['session=; Path=/; HttpOnly; Max-Age=0']);
    assert.strictEqual(response.headers.get('x-not-forwarded'), null, 'only cookies carry over to the error response');
    const errPayload = await response.json() as { error?: { code?: number; data?: { name?: string } } };
    assert.strictEqual(errPayload.error?.code, 401);
    assert.strictEqual(errPayload.error?.data?.name, 'NotAuthenticated');

    const plain = await call('plainThrow');
    assert.strictEqual(plain.status, 200);
    assert.deepStrictEqual(plain.headers.getSetCookie(), []);
    assert.strictEqual(plain.headers.get('content-type'), 'application/json');
    const plainPayload = await plain.json() as { error?: { code?: number; data?: { name?: string } } };
    assert.strictEqual(plainPayload.error?.code, 409);
    assert.strictEqual(plainPayload.error?.data?.name, 'AlreadyExists');

    // Only cookie deletions survive an error response.
    const signInThrow = await call('signInThenThrow');
    assert.deepStrictEqual(signInThrow.headers.getSetCookie(), [], 'a live session cookie must not ride an error');
    assert.strictEqual((await signInThrow.json() as { error?: { code?: number } }).error?.code, 403);

    const mixed = await call('liveAndClearThenThrow');
    assert.deepStrictEqual(mixed.headers.getSetCookie(), ['bridge=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
    assert.strictEqual((await mixed.json() as { error?: { code?: number } }).error?.code, 403);

    // Success responses still carry live cookies.
    const ok = await call('signInOk');
    assert.deepStrictEqual(ok.headers.getSetCookie(), ['session=s3cr3t; Path=/; HttpOnly; Max-Age=3600']);

    // Every cookie of a success response arrives as its own Set-Cookie, attributes intact.
    const two = await call('twoCookiesOk');
    assert.deepStrictEqual(two.headers.getSetCookie(), [
      'session=abc; Path=/; HttpOnly; Secure; SameSite=Lax',
      'bridge=xyz; Path=/; Max-Age=300; HttpOnly; Secure',
    ]);
    assert.strictEqual((await two.json() as { result?: unknown }).result, 'ok');
  });
  it('answers a 4xx ApiError with its HTTP status only on an httpErrorStatus namespace', async () => {
    const port = await getAvailablePort();
    tempDir = join(tmpdir(), `dev-rpc-status-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    const errorsModule = join(__dirname, '..', 'errors.js').replace(/\\/g, '/');
    const apiModule = join(__dirname, '..', 'api.js').replace(/\\/g, '/');
    writeFileSync(join(tempDir, 'backend.ts'), `
import { ApiError } from '${errorsModule}';
import { ApiNamespace } from '${apiModule}';
const methods = () => ({
  unauthorized: async () => { throw new ApiError('Authentication required', 401, { name: 'NotAuthenticated' }); },
  forbidden: async () => { throw new ApiError('Forbidden', 403, { name: 'Forbidden' }); },
  unavailable: async () => { throw new ApiError('Try later', 503); },
  ok: async () => 'ok',
});
// One handler function per namespace: ApiNamespace tags the function it is given.
export const strictApi = new ApiNamespace({ id: 'app' }, 'strictApi', () => methods(), { httpErrorStatus: true });
export const testApi = new ApiNamespace({ id: 'app' }, 'testApi', () => methods());
`);
    startDevProcess(port);
    const call = async (method: string) => {
      const response = await fetchWhenReady(`http://127.0.0.1:${port}/cdk-blocks/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: 1 }),
      });
      return { status: response.status, body: await response.text() };
    };

    const strict401 = await call('strictApi.unauthorized');
    const default401 = await call('testApi.unauthorized');
    assert.strictEqual(strict401.status, 401);
    assert.strictEqual(default401.status, 200);
    assert.strictEqual(strict401.body, default401.body, 'the JSON-RPC error body is the same either way');
    assert.strictEqual(JSON.parse(strict401.body).error.code, 401);

    assert.strictEqual((await call('strictApi.forbidden')).status, 403);
    assert.strictEqual((await call('testApi.forbidden')).status, 200);
    // 5xx and success responses are unchanged by the option.
    assert.strictEqual((await call('strictApi.unavailable')).status, 200);
    assert.strictEqual((await call('strictApi.ok')).status, 200);
  });

  for (const binaryRoute of [false, true]) it(`holds a call to the request limit of the compute its path routes to (${binaryRoute ? 'with' : 'without'} a binary RawRoute)`, async () => {
    const port = await getAvailablePort();
    tempDir = join(tmpdir(), `dev-rpc-limit-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    const apiModule = join(__dirname, '..', 'api.js').replace(/\\/g, '/');
    const scopeModule = join(__dirname, '..', 'common', 'index.js').replace(/\\/g, '/');
    writeFileSync(join(tempDir, 'backend.ts'), `
import { ApiNamespace } from '${apiModule}';
import { Scope } from '${scopeModule}';
import { RawRoute } from '${join(__dirname, '..', 'index.js').replace(/\\/g, '/')}';
// Shaped like the runtime Compute block: resolve() yields the concrete compute.
const container = { resolve: () => ({ type: 'container' as const }) };
const methods = () => ({ size: async (text: string) => text.length });
// One handler function per namespace: ApiNamespace tags the function it is given.
export const lambdaApi = new ApiNamespace({ id: 'app' }, 'lambdaApi', () => methods());
export const containerApi = new ApiNamespace({ id: 'app' }, 'containerApi', () => methods(), { compute: container });
const workers = new Scope('workers', { parent: { id: 'app' }, compute: container });
export const scopedApi = new ApiNamespace(workers, 'scopedApi', () => methods());
new RawRoute({ id: 'app' }, 'upload', { method: 'PUT', path: '/upload', binary: ${binaryRoute}, handler: async () => {} });
`);
    startDevProcess(port);
    const sevenMiB = 'x'.repeat(7 * 1024 * 1024);
    // Under Lambda's 6 MiB as sent, over it once API Gateway base64-encodes the body for a binary route.
    const fiveMiB = 'x'.repeat(5 * 1024 * 1024);
    const call = async (path: string, method: string, text: string) => {
      const response = await fetchWhenReady(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: [text], id: 1 }),
      });
      return JSON.parse(await response.text());
    };

    // A serverless namespace answers a small call and refuses what Lambda would never receive.
    assert.strictEqual((await call('/cdk-blocks/api/lambdaApi', 'lambdaApi.size', 'abc')).result, 3);
    if (!binaryRoute) {
      assert.strictEqual((await call('/cdk-blocks/api/lambdaApi', 'lambdaApi.size', fiveMiB)).result, fiveMiB.length);
    }
    const refused = await call('/cdk-blocks/api/lambdaApi', 'lambdaApi.size', binaryRoute ? fiveMiB : sevenMiB);
    assert.strictEqual(refused.error?.code, 413);
    assert.strictEqual(refused.error?.data?.name, 'PayloadTooLarge');
    assert.match(refused.error?.message, /Lambda invoke payload limit/);

    // A container namespace, by its own compute or its scope's, keeps the 10 MiB limit.
    assert.strictEqual((await call('/cdk-blocks/api/containerApi', 'containerApi.size', sevenMiB)).result, sevenMiB.length);
    assert.strictEqual((await call('/cdk-blocks/api/scopedApi', 'scopedApi.size', sevenMiB)).result, sevenMiB.length);

    // The bare endpoint reaches the default (Lambda) compute whatever namespace the body names.
    const bare = await call('/cdk-blocks/api', 'containerApi.size', sevenMiB);
    assert.strictEqual(bare.error?.data?.name, 'PayloadTooLarge');
    assert.match(bare.error?.message, /Lambda invoke payload limit/);
  });

  it('dispatches only to the methods an API defines — never inherited members or exported blocks', async () => {
    const port = await getAvailablePort();
    tempDir = join(tmpdir(), `dev-rpc-dispatch-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    const apiModule = join(__dirname, '..', 'api.js').replace(/\\/g, '/');
    writeFileSync(join(tempDir, 'backend.ts'), `
import { ApiNamespace } from '${apiModule}';
const shared = { async composed() { return 'composed'; } };
export const api = new ApiNamespace({ id: 'app' }, 'api', (_ctx: any) => ({
  async echo(msg: string) { return msg; },
  async viaThis() { return this.echo('bound'); },
  ...shared,
  async toString() { return 'app-defined toString'; },
}));
export const auth = new ApiNamespace({ id: 'app' }, 'auth', (_ctx: any) => ({
  getAuthState: async () => ({ state: 'signedOut' }),
  setAuthState: async (input: { action: string }) => ({ state: 'signedOut', action: input.action }),
}));
export const plainApi = { async ping() { return 'pong'; } };
// A handler may return a class instance: its class's methods are endpoints, a
// non-enumerable own property is not (api.ts ApiNamespace docs, #850 review S2).
class ClassMethods { async ping() { return 'class pong'; } }
export const classApi = new ApiNamespace({ id: 'app' }, 'classApi', (_ctx: any) => {
  const methods = new ClassMethods();
  Object.defineProperty(methods, 'hidden', { value: async () => 'hidden', enumerable: false });
  return methods;
});
class FakeBlock {
  readonly id = 'notes';
  readonly fullId = 'app-notes';
  async get(_key: string) { return 'stored-secret'; }
}
export const notes = new FakeBlock();
`);
    writeFileSync(join(tempDir, 'preload.mjs'), `
if (!process.loadEnvFile) {
  process.loadEnvFile = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
}
`);
    writeFileSync(join(tempDir, 'run-dev.ts'), `
import { startDevServer } from '${join(__dirname, 'dev-server.js').replace(/\\/g, '/')}';
startDevServer({ backendPath: '${join(tempDir, 'backend.ts').replace(/\\/g, '/')}', port: ${port} });
`);

    const tsxBin = join(__dirname, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
    devProcess = spawn(tsxBin, ['--import', join(tempDir, 'preload.mjs'), join(tempDir, 'run-dev.ts')], {
      cwd: tempDir,
      env: { ...process.env, CDK_DISABLE_CLI_TELEMETRY: '1', BLOCKS_DEV_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    devProcess.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    devProcess.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    const call = async (method: string, params: unknown[] = []) => {
      const res = await fetch(`http://127.0.0.1:${port}/cdk-blocks/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };

    const deadline = Date.now() + 15_000;
    let first: Awaited<ReturnType<typeof call>> | undefined;
    let lastError: unknown;
    while (!first && Date.now() < deadline) {
      try {
        first = await call('api.echo', ['hi']);
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    assert.ok(first, `Dev server did not respond: ${String(lastError)}\nstdout: ${stdout}\nstderr: ${stderr}`);
    assert.strictEqual(first.body.result, 'hi');

    const unknownMethod = (method: string, ns: string) =>
      ({ jsonrpc: '2.0', error: { code: -32601, message: `Method not found: '${method}' on API '${ns}'` }, id: 1 });

    // Every Object.prototype member is "method not found" — exactly like an unknown name.
    const inherited = [
      'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
      'toLocaleString', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', '__proto__',
    ];
    for (const name of inherited) {
      const r = await call(`auth.${name}`, [{ action: 'x' }]);
      assert.strictEqual(r.status, 200, name);
      assert.deepStrictEqual(r.body, unknownMethod(name, 'auth'), name);
    }
    const unknown = await call('auth.doesNotExist');
    assert.deepStrictEqual(unknown.body, unknownMethod('doesNotExist', 'auth'));

    // Crafted paths can't walk the prototype chain.
    for (const [wire, method] of [['api.__proto__.toString', '__proto__.toString'], ['api.constructor.constructor', 'constructor.constructor'], ['api.echo.call', 'echo.call']]) {
      assert.deepStrictEqual((await call(wire, ['x'])).body, unknownMethod(method, 'api'), wire);
    }
    // A class instance's non-enumerable own property and its `constructor` are not endpoints.
    assert.deepStrictEqual((await call('classApi.hidden')).body, unknownMethod('hidden', 'classApi'));
    assert.deepStrictEqual((await call('classApi.constructor')).body, unknownMethod('constructor', 'classApi'));
    // Unknown / inherited / exported-block namespaces are all "API not found", listing only real APIs.
    for (const ns of ['constructor', '__proto__', 'toString', 'notes', 'nope']) {
      const r = await call(`${ns}.get`, ['k']);
      assert.strictEqual(r.body.error?.code, -32601, ns);
      assert.strictEqual(r.body.error?.message, `Method not found: API '${ns}' not found. Available: api, auth, classApi, plainApi`, ns);
      assert.strictEqual('data' in r.body.error, false, ns);
    }

    // Legitimate methods still dispatch.
    const legit: Array<[string, unknown[], unknown]> = [
      ['api.composed', [], 'composed'],
      ['api.viaThis', [], 'bound'],
      ['api.toString', [], 'app-defined toString'],
      ['plainApi.ping', [], 'pong'],
      ['classApi.ping', [], 'class pong'],
      ['auth.getAuthState', [], { state: 'signedOut' }],
      ['auth.setAuthState', [{ action: 'signOut' }], { state: 'signedOut', action: 'signOut' }],
    ];
    for (const [wire, params, expected] of legit) {
      const r = await call(wire, params);
      assert.ok(!r.body.error, `${wire} errored: ${JSON.stringify(r.body.error)}`);
      assert.deepStrictEqual(r.body.result, expected, wire);
    }
  });
});
