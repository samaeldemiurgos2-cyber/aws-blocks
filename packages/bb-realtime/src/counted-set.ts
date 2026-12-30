// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A set for callbacks that several subscriptions can share (internal). It holds and calls a function once, however
 * often it was added, and drops it when it was deleted as often as added. No Node-only imports: both client
 * middlewares, which also run in the browser, share this.
 */
export class CountedSet<T> {
	private readonly counts = new Map<T, number>();

	get size(): number {
		return this.counts.size;
	}

	add(value: T): void {
		this.counts.set(value, (this.counts.get(value) ?? 0) + 1);
	}

	delete(value: T): void {
		const left = (this.counts.get(value) ?? 0) - 1;
		if (left > 0) {
			this.counts.set(value, left);
		} else {
			this.counts.delete(value);
		}
	}

	clear(): void {
		this.counts.clear();
	}

	forEach(callback: (value: T) => void): void {
		for (const value of this.counts.keys()) callback(value);
	}
}
