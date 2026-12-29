// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Lifetime: the owner of work that must stop when the thing it was started for is gone.
 * Internal: not in the package's export map. The chat clients use one per open conversation, one
 * per turn, one per load and one per subscription (see chat-session.ts).
 *
 * An operation is a generator whose external calls are steps: `const x = yield* step(() => api.get())`.
 * The owner starts each step and resumes the operation with its result, and does neither once it is
 * closed. The check and the code that follows it run in one synchronous job, so no close() can fall
 * between them. An `await` cannot give that: the awaited promise settles one microtask or more before
 * the code after it runs, and a close() in that gap is missed unless every await is followed by its
 * own check.
 */

/** One external call of an operation. It is only made while the owner is open. */
type Step = () => unknown;

/**
 * An operation run by a {@link Lifetime}. It is abandoned, not unwound, when its owner closes: no
 * `catch` or `finally` in it runs, so what it must release is registered with the owner instead.
 */
export type Operation<T> = Generator<Step, T, unknown>;

/** Make one external call from an operation, and wait for its result. A failure is thrown here. */
export function* step<T>(call: () => T | PromiseLike<T>): Generator<Step, T, unknown> {
	// The runner resumes a step with what its own call resolved to (see Lifetime.run).
	return (yield call) as T;
}

export class Lifetime {
	/** What close() has left to do; null once it ran. */
	#closers: Set<() => void> | null = new Set();

	get closed(): boolean {
		return this.#closers === null;
	}

	/**
	 * End it: release everything it owns, and stop and settle its operations. Synchronous, and a
	 * no-op the second time.
	 */
	close(): void {
		const closers = this.#closers;
		this.#closers = null;
		for (const closer of closers ?? []) closer();
	}

	/** Run `closer` on close(), or at once when already closed. Returns a function that withdraws it. */
	onClose(closer: () => void): () => void {
		const closers = this.#closers;
		if (!closers) {
			closer();
			return () => {};
		}
		closers.add(closer);
		return () => closers.delete(closer);
	}

	/** A lifetime that ends with this one, or earlier. */
	child(): Lifetime {
		const child = new Lifetime();
		child.endWith(this);
		return child;
	}

	/** Close this one when `parent` closes. */
	protected endWith(parent: Lifetime): void {
		const withdraw = parent.onClose(() => this.close());
		this.onClose(withdraw);
	}

	/**
	 * Own a resource that arrives later: it is released on close(), or on arrival when that comes
	 * after close(). Either way exactly once.
	 */
	own<T>(arriving: PromiseLike<T>, release: (resource: T) => void): PromiseLike<T> {
		return arriving.then((resource) => {
			this.onClose(() => release(resource));
			return resource;
		});
	}

	/** `callback`, made to do nothing once this is closed. For callbacks handed to other code. */
	whileOpen<A extends unknown[]>(callback: (...args: A) => void): (...args: A) => void {
		return (...args) => {
			if (!this.closed) callback(...args);
		};
	}

	/**
	 * Run an operation. Resolves with its result, or with undefined as soon as this is closed, also
	 * when the step it waits for never settles. Rejects with what the operation throws while open.
	 */
	run<T>(operation: () => Operation<T>): Promise<T | undefined> {
		return new Promise((resolve, reject) => {
			const withdraw = this.onClose(() => resolve(undefined));
			if (this.closed) return;
			const steps = operation();
			const advance = (resume: () => IteratorResult<Step, T>): void => {
				if (this.closed) return;
				let next: IteratorResult<Step, T>;
				try {
					next = resume();
				} catch (err) {
					withdraw();
					reject(err);
					return;
				}
				if (next.done) {
					withdraw();
					resolve(next.value);
					return;
				}
				// The code up to this step can have called back into the app, which can have closed us.
				if (this.closed) return;
				const call = next.value;
				new Promise((settle) => settle(call())).then(
					(value) => advance(() => steps.next(value)),
					(err) => advance(() => steps.throw(err)),
				);
			};
			advance(() => steps.next());
		});
	}
}
