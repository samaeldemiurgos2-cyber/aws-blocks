// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

/**
 * The adapters report progress on stderr only. In a `node --test` child, stdout
 * carries the file's results to the runner, and on Node 22 and 24 an adapter
 * line such as `🔗 Detected …` that lands next to one of the runner's messages
 * can fail the whole file with "Unable to deserialize cloned data". Keeping
 * stdout free also leaves it usable for output a caller pipes.
 *
 * `*_template.ts` files are skipped: they hold code that runs in the deployed
 * Lambda function, where stdout goes to the function's logs.
 */
const adaptersSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/adapters');
const STDOUT_WRITE = /\bprocess\.stdout\.write\b|\bconsole\.(log|info|debug|dir|table)\(/;

const adapterSources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return adapterSources(file);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('_template.ts')) {
      return [];
    }
    return [file];
  });

void describe('adapters write progress to stderr', () => {
  void it('no adapter module writes to stdout', () => {
    const files = adapterSources(adaptersSrc);
    assert.ok(files.length > 5, `expected adapter sources in ${adaptersSrc}`);
    const hits = files.flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => (STDOUT_WRITE.test(line) ? [`${path.relative(adaptersSrc, file)}:${i + 1}: ${line.trim()}`] : [])),
    );
    assert.deepStrictEqual(hits, [], 'use process.stderr.write (or console.warn / console.error) for adapter progress');
  });
});
