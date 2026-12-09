// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Re-run `read` until `predicate` holds, for at most `timeoutMs`, and return
 * the last result so the caller's assertions report what `read` showed.
 *
 * Use it to wait out an eventually consistent read on AWS. The local mock is
 * strongly consistent, so there it returns on the first read.
 */
export async function pollUntil<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  { timeoutMs = 15000, intervalMs = 500 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!predicate(last) && Date.now() < deadline) {
    await sleep(intervalMs);
    last = await read();
  }
  return last;
}
