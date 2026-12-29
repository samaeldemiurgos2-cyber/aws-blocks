// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { AdaptiveRetryStrategy } from '@smithy/core/retry';

const QUIET_MS = 30_000;

type Strategy = Pick<AdaptiveRetryStrategy, 'acquireInitialRetryToken' | 'refreshRetryTokenForRetry' | 'recordSuccess'>;

/**
 * The SDK's adaptive retry, which paces calls after a throttle, but which starts over once
 * `QUIET_MS` have passed without one. The SDK's own rate limiter never switches off, so a single
 * throttle would delay every later parallel burst for the life of the process.
 *
 * The whole strategy is replaced, not only its rate limiter: the retry budget refills only on
 * successful calls, and an unpaced burst on a spent budget fails instead of retrying.
 *
 * Use one instance per client: it tracks that client's rate.
 */
export class QuietResetRetryStrategy implements Strategy {
	/** The SDK reports this in the user agent. */
	readonly mode = 'adaptive';
	private strategy: AdaptiveRetryStrategy;
	private lastThrottle?: number;
	private waiting = 0;

	constructor(private readonly maxAttempts: number) {
		this.strategy = new AdaptiveRetryStrategy(maxAttempts);
	}

	acquireInitialRetryToken: Strategy['acquireInitialRetryToken'] = (scope) => {
		// Calls still queued behind the limiter mean the load is above the quota.
		if (this.lastThrottle !== undefined && this.waiting === 0 && Date.now() - this.lastThrottle >= QUIET_MS) {
			this.strategy = new AdaptiveRetryStrategy(this.maxAttempts);
			this.lastThrottle = undefined;
		}
		return this.track(this.strategy.acquireInitialRetryToken(scope));
	};

	refreshRetryTokenForRetry: Strategy['refreshRetryTokenForRetry'] = (token, errorInfo) => {
		if (errorInfo.errorType === 'THROTTLING') this.lastThrottle = Date.now();
		return this.track(this.strategy.refreshRetryTokenForRetry(token, errorInfo));
	};

	recordSuccess: Strategy['recordSuccess'] = (token) => this.strategy.recordSuccess(token);

	private async track<T>(pending: Promise<T>): Promise<T> {
		this.waiting++;
		try {
			return await pending;
		} finally {
			this.waiting--;
		}
	}
}
