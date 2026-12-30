// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * When a dropped client socket is opened again (internal). No Node-only imports:
 * both client middlewares, which also run in the browser, share this.
 */

/**
 * Reconnect attempts within one outage before the client gives up: a quick one,
 * then five after waits of 31 to 46.5 seconds in total. Without the quick one,
 * all six back off, with waits of 32 to 48 seconds. The time each attempt takes
 * to fail comes on top, and nothing limits it for a socket that stalls.
 */
export const MAX_RECONNECT = 6;

/** The quick attempt is spread over this window, so clients cut together do not all connect at once. */
const QUICK_RETRY_WINDOW_MS = 500;

/** At most one quick attempt per connection in this time, so a socket that connects and drops in a loop is retried at the backoff pace. */
const QUICK_RETRY_EVERY_MS = 30_000;

export interface ReconnectState {
	/** Attempts made in the current outage; the middleware sets it to 0 when the outage is over. */
	reconnectAttempts: number;
	/** When the last quick attempt was scheduled (epoch milliseconds). */
	quickRetryAt?: number;
}

/**
 * Counts one more attempt and returns the wait before it, in milliseconds.
 * Jitter only lengthens the backoff: shortening it would give up sooner on a
 * server that is down, and try it more often.
 */
export function nextReconnectDelay(state: ReconnectState): number {
	const attemptsBefore = state.reconnectAttempts++;
	if (attemptsBefore === 0) {
		const now = Date.now();
		if (state.quickRetryAt === undefined || now - state.quickRetryAt >= QUICK_RETRY_EVERY_MS) {
			state.quickRetryAt = now;
			return Math.random() * QUICK_RETRY_WINDOW_MS;
		}
	}
	const backoffMs = 1000 * 2 ** Math.max(0, attemptsBefore - 1);
	return backoffMs * (1 + Math.random() / 2);
}
