// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Windows can't give the dev server a process's command line cheaply, so a
// record there holds `command: ''`, and a pid that Windows has since handed to
// another process matched it: `npm run dev` refused to start after a hard kill.
// There, a live pid counts as the recorded process only if it started before
// the record was written. These tests run the claim with `process.platform`
// stubbed to `win32` and the process table and file times injected.

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import {
  claimDevPidfile,
  type ClaimPidfileDeps,
  type DevServerPidRecord,
  liveDevSession,
  windowsStartTime,
} from './dev-pidfile.js';
import type { WindowsProcess } from './process-tree.js';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

const WRITTEN = Date.UTC(2026, 11, 28, 10, 0, 0);
const path = 'C:/app/.cdk-blocks-sandbox/dev-server.3000.pid';
const self: DevServerPidRecord = { pid: 2000, ppid: 900, port: 3000, command: '', parentCommand: '' };
/** A record that a dev server on Windows wrote: no command lines. */
const recorded = JSON.stringify({ pid: 1000, ppid: 500, port: 3000, command: '', parentCommand: '', token: 't-1' });

/** An in-memory file system that also keeps each file's last write time. */
function memoryFs(initial: Record<string, string>, writtenAt: Record<string, number> = {}) {
  const files = new Map(Object.entries(initial));
  const times = new Map(Object.entries(writtenAt));
  const write = (p: string, body: string): void => {
    files.set(p, body);
    times.set(p, WRITTEN + 3_600_000);
  };
  const deps: Partial<ClaimPidfileDeps> = {
    createExclusive: (p, body) => {
      if (files.has(p)) return false;
      write(p, body);
      return true;
    },
    read: (p) => files.get(p) ?? null,
    replace: write,
    remove: (p) => {
      files.delete(p);
      times.delete(p);
    },
    siblings: (p) => [...files.keys()].filter((f) => f.startsWith(`${p}.`)),
    peers: (p) =>
      [...files.keys()].filter((f) => f !== p && /\/dev-server\.\d+\.pid$/.test(f) && f.slice(0, f.lastIndexOf('/')) === p.slice(0, p.lastIndexOf('/'))),
    writtenAt: (p) => times.get(p) ?? null,
    commandOf: () => '',
    sleep: () => {},
  };
  return { files, deps };
}

describe('claimDevPidfile on Windows — a reused pid does not hold the port', () => {
  beforeEach(() => stubPlatform('win32'));
  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('starts when the recorded pid now belongs to a process created after the record was written', () => {
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, {
      ...fs.deps,
      isAlive: () => true,
      startedAt: (pid) => (pid === 1000 ? WRITTEN + 60_000 : WRITTEN - 60_000),
    });
    assert.strictEqual(claim.acquired, true, JSON.stringify(claim));
    assert.strictEqual(JSON.parse(fs.files.get(path) ?? '{}').pid, 2000, 'the new start owns the pidfile');
  });

  it('refuses while the recorded pid is the process that wrote the record', () => {
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, { ...fs.deps, isAlive: () => true, startedAt: () => WRITTEN - 5_000 });
    assert.deepStrictEqual(claim, { acquired: false, reason: 'a dev server is already running on :3000 (pid 1000)', port: 3000 });
    assert.strictEqual(fs.files.get(path), recorded);
  });

  it('refuses while the write time reads a little earlier than the start, as FAT rounds it down', () => {
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, { ...fs.deps, isAlive: () => true, startedAt: () => WRITTEN + 2_000 });
    assert.strictEqual(claim.acquired, false);
  });

  it("refuses when Windows can't say when the pid started (the guard stays as strict as before)", () => {
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, { ...fs.deps, isAlive: () => true, startedAt: () => undefined });
    assert.strictEqual(claim.acquired, false);
    assert.strictEqual(fs.files.get(path), recorded);
  });

  it("refuses when the record's write time can't be read", () => {
    const fs = memoryFs({ [path]: recorded });
    const claim = claimDevPidfile(path, self, { ...fs.deps, isAlive: () => true, startedAt: () => WRITTEN + 60_000 });
    assert.strictEqual(claim.acquired, false);
  });

  it('starts when the recorded pid exited before Windows was asked when it started', () => {
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, { ...fs.deps, isAlive: () => true, startedAt: () => null });
    assert.strictEqual(claim.acquired, true);
  });

  it("starts when a reused pid holds a dead claimant's reap file", () => {
    // A start killed while it held the stale record's reap file leaves that file; its pid, reused, kept it "busy".
    const reap = `${path}.reap-t-1`;
    const holder = JSON.stringify({ pid: 3000, ppid: 1, port: 0, command: '', token: 'r-1' });
    const fs = memoryFs({ [path]: recorded, [reap]: holder }, { [path]: WRITTEN, [reap]: WRITTEN });
    const claim = claimDevPidfile(path, self, {
      ...fs.deps,
      isAlive: (pid) => pid === 3000,
      startedAt: (pid) => (pid === 3000 ? WRITTEN + 60_000 : null),
    });
    assert.strictEqual(claim.acquired, true, JSON.stringify(claim));
    assert.ok(!fs.files.has(reap), 'the dead holder is reaped');
  });

  it("finds no live session when the app's record on another port names a reused pid", () => {
    const other = 'C:/app/.cdk-blocks-sandbox/dev-server.4100.pid';
    const fs = memoryFs({ [other]: recorded.replace('3000', '4100') }, { [other]: WRITTEN });
    const deps = { ...fs.deps, isAlive: () => true, startedAt: () => WRITTEN + 60_000 };
    assert.strictEqual(liveDevSession('C:/app', { ...deps, peers: () => [other] }), null);
    const live = liveDevSession('C:/app', { ...deps, peers: () => [other], startedAt: () => WRITTEN - 60_000 });
    assert.deepStrictEqual(live, { pid: 1000, port: 4100, starting: false });
  });
});

describe('claimDevPidfile off Windows — liveness is unchanged', () => {
  beforeEach(() => stubPlatform('linux'));
  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('never asks when a process started, and keeps relying on the command line', () => {
    let asked = 0;
    const fs = memoryFs({ [path]: recorded }, { [path]: WRITTEN });
    const claim = claimDevPidfile(path, self, {
      ...fs.deps,
      isAlive: () => true,
      startedAt: () => {
        asked++;
        return WRITTEN + 60_000;
      },
    });
    assert.strictEqual(claim.acquired, false, 'an empty recorded command line matches, as before');
    assert.strictEqual(asked, 0);
  });
});

describe('windowsStartTime — when a process started, from one CIM query', () => {
  const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000;
  const filetime = (ms: number) => String(BigInt(ms + FILETIME_EPOCH_OFFSET_MS) * 10_000n);
  const proc = (pid: number, ms: number): [number, WindowsProcess] => [pid, { pid, ppid: 4, created: filetime(ms), command: '' }];

  it('reads the creation time of the pid, in ms since the epoch, and asks for this process too', () => {
    let asked: readonly number[] | undefined;
    const started = windowsStartTime(1000, (pids) => {
      asked = pids;
      return new Map([proc(1000, WRITTEN), proc(process.pid, WRITTEN - 1)]);
    });
    assert.strictEqual(started, WRITTEN);
    assert.deepStrictEqual(asked, [1000, process.pid]);
  });

  it('is null for a pid that is not running', () => {
    assert.strictEqual(windowsStartTime(1000, () => new Map([proc(process.pid, WRITTEN)])), null);
  });

  it('is undefined when the query failed: it always finds this process', () => {
    assert.strictEqual(windowsStartTime(1000, () => new Map()), undefined);
  });
});
