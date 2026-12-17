// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared serialization logic for the Logger building block.
 * Handles safe JSON serialization with circular reference detection,
 * BigInt conversion, Error object extraction, and log level filtering.
 */

import { currentRequestId } from '@aws-cdk-blocks/core/bb-utils';
import type { LogLevel } from './types.js';
import { LoggingErrors } from './errors.js';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
};

/** Whether `value` is one of the known {@link LogLevel} names (exact, lower-case). */
export function isLogLevel(value: unknown): value is LogLevel {
	return typeof value === 'string' && Object.hasOwn(LEVEL_PRIORITY, value);
}

/**
 * Check whether a message at `messageLevel` should be emitted given `configuredLevel`.
 */
export function shouldLog(messageLevel: LogLevel, configuredLevel: LogLevel): boolean {
	return LEVEL_PRIORITY[messageLevel] >= LEVEL_PRIORITY[configuredLevel];
}

/**
 * Process a context value for serialization. Extracts Error instances into
 * plain objects with name/message/stack.
 */
export function processValue(value: unknown): unknown {
	if (value instanceof Error) {
		return { name: value.name, message: value.message, stack: value.stack };
	}
	return value;
}

/**
 * How many times one object is written out in a single entry before further
 * references to it become `"[Repeated]"`. Without a cap, a graph whose nodes are
 * shared at several levels (`leaf = { a: leaf, b: leaf }`, repeated) expands once
 * per path, which grows exponentially; the cap keeps output linear in the
 * number of distinct objects.
 */
const MAX_REPEATS = 8;

/**
 * Safely stringify an object, handling circular references and BigInt values.
 * Falls back to a degraded entry on unexpected serialization failure.
 */
export function safeStringify(obj: Record<string, unknown>): string {
	// Objects on the path from the root to the value being serialized. Only an
	// ancestor makes a reference circular: the same object reached through two
	// sibling keys (`{ a: o, b: o }`) is serialized both times.
	const ancestors: object[] = [];
	// How many times each object has been expanded so far (see MAX_REPEATS).
	const expansions = new WeakMap<object, number>();
	try {
		// A `function` (not an arrow) so JSON.stringify binds `this` to the object
		// that holds `key`, which tells us where in the tree we are.
		return JSON.stringify(obj, function (this: unknown, _key, value) {
			if (typeof value === 'bigint') return value.toString();
			if (typeof value === 'object' && value !== null) {
				// Unwind to the holder: anything above it on the stack belongs to a
				// branch that has already been fully serialized.
				while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
				if (ancestors.includes(value)) return '[Circular]';
				const count = (expansions.get(value) ?? 0) + 1;
				if (count > MAX_REPEATS) return '[Repeated]';
				expansions.set(value, count);
				ancestors.push(value);
			}
			if (typeof value === 'function' || typeof value === 'symbol') {
				return '[unserializable]';
			}
			return value;
		});
	} catch {
		return JSON.stringify({
			level: obj.level,
			message: obj.message,
			timestamp: obj.timestamp,
			logger: obj.logger,
			// Keep the correlation ids: degraded lines are the ones most worth tracing.
			awsRequestId: typeof obj.awsRequestId === 'string' ? obj.awsRequestId : undefined,
			requestId: typeof obj.requestId === 'string' ? obj.requestId : undefined,
			traceId: typeof obj.traceId === 'string' ? obj.traceId : undefined,
			_serializationError: LoggingErrors.SerializationFailed,
		});
	}
}

/**
 * Structural log fields that the logger owns. User context keys that collide
 * with these are NOT allowed to overwrite the real values — otherwise a context
 * key like `{ level: 'debug' }` on an error log would silently corrupt the
 * entry and break level-based CloudWatch filtering/queries.
 */
const RESERVED_FIELDS = new Set(['level', 'message', 'timestamp', 'logger', 'traceId', 'awsRequestId']);

/**
 * Key under which the local Tracer registers functions that report the active
 * trace id. Deployed, the trace id comes from `_X_AMZN_TRACE_ID`; locally the
 * mock Tracer registers a provider here so entries carry the same field. It is
 * a global symbol rather than an import because the Tracer depends on the Logger.
 */
const TRACE_ID_PROVIDERS_KEY = Symbol.for('@aws-cdk-blocks/bb-logger/trace-id-providers');

function localTraceIdFromProviders(): string | undefined {
	const providers: unknown = Reflect.get(globalThis, TRACE_ID_PROVIDERS_KEY);
	if (!(providers instanceof Set)) return undefined;
	for (const ref of providers) {
		if (!(ref instanceof WeakRef)) continue;
		const provider: unknown = ref.deref();
		if (provider === undefined) {
			// The Tracer that owned this provider was collected.
			providers.delete(ref);
			continue;
		}
		if (typeof provider !== 'function') continue;
		try {
			const id = provider();
			if (typeof id === 'string' && id) return id;
		} catch {
			// A failing provider must never break logging.
		}
	}
	return undefined;
}

/**
 * Build a serialized log entry string. Structural fields are written first to
 * guarantee consistent JSON property order (`level` always appears first), then
 * user contexts are merged — reserved keys are skipped so user data can never
 * clobber level/message/timestamp/logger/traceId/awsRequestId.
 *
 * @param level - Log severity level.
 * @param message - Log message.
 * @param loggerName - The logger's identifier.
 * @param contexts - Array of context objects to merge (later entries override earlier).
 * @returns A JSON string ready to be written to stdout/stderr.
 */
export function buildEntry(
	level: LogLevel,
	message: string,
	loggerName: string,
	contexts: Record<string, unknown>[],
): string {
	const now = Date.now();
	const entry: Record<string, unknown> = {
		level,
		message,
		timestamp: new Date(now).toISOString(),
		logger: loggerName,
	};

	// The Lambda invocation's awsRequestId, so every line one request logs can be
	// correlated. Reserved, so context can't replace it; an app's own `requestId`
	// context field is a separate key and is left alone.
	const awsRequestId = currentRequestId();
	if (awsRequestId) entry.awsRequestId = awsRequestId;

	// Merge user context — reserved keys are skipped (structural fields already written above).
	for (const ctx of contexts) {
		for (const [key, value] of Object.entries(ctx)) {
			if (RESERVED_FIELDS.has(key)) continue;
			entry[key] = processValue(value);
		}
	}

	const rawTraceId = process.env._X_AMZN_TRACE_ID;
	if (rawTraceId) {
		const rootMatch = rawTraceId.match(/Root=([^;]+)/);
		entry.traceId = rootMatch ? rootMatch[1] : rawTraceId;
	} else {
		const localTraceId = localTraceIdFromProviders();
		if (localTraceId) entry.traceId = localTraceId;
	}

	return safeStringify(entry);
}
