// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cognito's `UsernameType` constraints (length 1–128 code points, pattern
 * `[\p{L}\p{M}\p{S}\p{N}\p{P}]+`: no whitespace, no control characters), as a
 * pure check both runtimes can run. The local engine refuses a new user's
 * `Username` with it (`engines/cognito-input-constraints.ts`), and
 * `auth-admin.ts` refuses an admin call's `username` with it before either
 * engine is reached, so the two runtimes answer the same
 * `InvalidParameterException`. See `engines/cognito-input-constraints.ts` for
 * the source of the constraints and how the local Unicode tables can differ
 * from Cognito's.
 *
 * Runtime-agnostic.
 *
 * @internal
 */

const USERNAME_MAX_LENGTH = 128;
/** `UsernameType`'s pattern, anchored: every character must be in one of these classes. */
const USERNAME_PATTERN = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]+$/u;

/**
 * Cognito's message for the first `UsernameType` constraint `username` breaks,
 * or `undefined` when it meets them all. Lengths count Unicode code points, as
 * Cognito does.
 *
 * @internal
 */
export function usernameConstraintViolation(username: string): string | undefined {
	const length = [...username].length;
	if (length < 1) {
		return "1 validation error detected: Value at 'username' failed to satisfy constraint: Member must have length greater than or equal to 1";
	}
	if (length > USERNAME_MAX_LENGTH) {
		return `1 validation error detected: Value at 'username' failed to satisfy constraint: Member must have length less than or equal to ${USERNAME_MAX_LENGTH}`;
	}
	if (!USERNAME_PATTERN.test(username)) {
		return "1 validation error detected: Value at 'username' failed to satisfy constraint: Member must satisfy regular expression pattern: [\\p{L}\\p{M}\\p{S}\\p{N}\\p{P}]+";
	}
	return undefined;
}
