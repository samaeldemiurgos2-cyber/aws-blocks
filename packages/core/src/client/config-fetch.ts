// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The browser's request for `config.json` (internal; not a package export).
 *
 * React Native shares this module and lacks `AbortSignal.timeout()` and `AbortSignal.any()`, hence
 * `AbortController` and `setTimeout`.
 */

/**
 * How long a call waits for `config.json` before it asks again. The first request stays open next to
 * the new one, so a slow network that is still delivering it does not start over.
 */
export const ASK_AGAIN_MS = 5_000;
/** How long a call then keeps waiting before it rejects. */
export const GIVE_UP_MS = 60_000;

interface Attempt {
	controller: AbortController;
	timer?: ReturnType<typeof setTimeout>;
	/** Unanswered for {@link ASK_AGAIN_MS}: the next call does not rely on this request. */
	overdue: boolean;
}

interface WaitingCall {
	resolve: (config: unknown) => void;
	timer?: ReturnType<typeof setTimeout>;
}

/** Open requests, oldest first. At most two: a page has six connections per origin on HTTP/1.1. */
const attempts: Attempt[] = [];
const waiting = new Set<WaitingCall>();

function close(attempt: Attempt): void {
	attempts.splice(attempts.indexOf(attempt), 1);
	clearTimeout(attempt.timer);
	attempt.controller.abort();
}

function closeAll(): void {
	while (attempts.length > 0) close(attempts[0]);
}

function answer(config: unknown): void {
	closeAll();
	for (const call of waiting) {
		clearTimeout(call.timer);
		call.resolve(config);
	}
	waiting.clear();
}

async function request(url: string, attempt: Attempt, init: RequestInit): Promise<void> {
	let text: string | undefined;
	try {
		const response = await fetch(url, { ...init, signal: attempt.controller.signal });
		text = response.ok ? await response.text() : undefined;
	} catch {
		if (!attempts.includes(attempt)) return;
		close(attempt);
		if (attempts.length === 0) answer(undefined);
		return;
	}
	if (!attempts.includes(attempt)) return;
	let config: unknown;
	try {
		if (text !== undefined) config = JSON.parse(text);
	} catch {
		// Not JSON, such as an HTML fallback page
	}
	answer(config);
}

/** Start a request unless the newest open one is recent. */
function ask(url: string): void {
	const newest = attempts.at(-1);
	if (newest && !newest.overdue) return;
	if (attempts.length === 2) close(attempts[1]);
	const attempt: Attempt = { controller: new AbortController(), overdue: false };
	// Chromium holds an identical request behind an open one for 20 s unless it bypasses the HTTP cache.
	const init: RequestInit = attempts.length > 0 ? { cache: 'no-store' } : {};
	attempts.push(attempt);
	attempt.timer = setTimeout(() => {
		attempt.overdue = true;
		attempt.timer = setTimeout(() => close(attempt), GIVE_UP_MS);
	}, ASK_AGAIN_MS);
	void request(url, attempt, init);
}

/**
 * GET the runtime config. Calls that wait at the same time share the requests, and the first HTTP
 * answer settles them all: with its JSON, or with `undefined` when it is not a 2xx or not JSON.
 * Also `undefined` when the network fails and no other request is open. Nothing is kept for later
 * calls, and a call never waits only for requests that were already overdue when it was made.
 * Every call must pass the same `url`: the requests are shared without comparing it.
 *
 * @throws Error when no request was answered within {@link ASK_AGAIN_MS} + {@link GIVE_UP_MS}.
 */
export function fetchConfigJson(url: string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const call: WaitingCall = { resolve };
		waiting.add(call);
		ask(url);
		// The second timer starts when the first fires, so a page that slept through both still
		// gives the new request its full time.
		call.timer = setTimeout(() => {
			ask(url);
			call.timer = setTimeout(() => {
				waiting.delete(call);
				if (waiting.size === 0) closeAll();
				const seconds = (ASK_AGAIN_MS + GIVE_UP_MS) / 1000;
				reject(
					new Error(
						`AWS CDK Blocks API URL not loaded: ${url} did not answer within ${seconds} seconds. The next call asks again.`,
					),
				);
			}, GIVE_UP_MS);
		}, ASK_AGAIN_MS);
	});
}
