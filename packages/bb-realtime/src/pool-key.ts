// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Client connection pool keys (internal). No Node-only imports: both client
 * middlewares, which also run in the browser, share this.
 */

/** One claim of a token's payload, read without checking the signature. `undefined` when absent or unreadable. */
function claimOfToken(token: string, claim: 'sub' | 'iat'): unknown {
	try {
		// Browser-safe decode (this module also runs in the browser, where `Buffer` is absent).
		const base64 = (token.split('.')[0] ?? '').replace(/-/g, '+').replace(/_/g, '/');
		const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
		return JSON.parse(new TextDecoder().decode(bytes))[claim];
	} catch {
		return undefined;
	}
}

/**
 * The principal a connect token names, read from its payload without checking
 * the signature: it only picks which pooled socket a handle uses, and the server
 * decides what the token is worth. `undefined` for a token with no principal
 * (or one that can't be read).
 */
export function principalOfToken(token: string): string | undefined {
	const sub = claimOfToken(token, 'sub');
	return typeof sub === 'string' ? sub : undefined;
}

/**
 * Whichever of two tokens for the same purpose and principal was issued last: it expires last and is the last one a
 * revocation reaches. `candidate` if they are equally old or can't be compared.
 */
export function newerToken(current: string | undefined, candidate: string): string {
	if (current === undefined) return candidate;
	const currentIat = claimOfToken(current, 'iat');
	const candidateIat = claimOfToken(candidate, 'iat');
	return typeof currentIat === 'number' && typeof candidateIat === 'number' && currentIat > candidateIat ? current : candidate;
}

/**
 * Pool key: one socket per endpoint and principal. The server ties a connection
 * to the principal of its connect token, so handles for different users (or a
 * user-bound handle and an unbound one) can't share a socket.
 */
export function poolKey(wsUrl: string, connectToken: string): string {
	const principal = principalOfToken(connectToken);
	return principal === undefined ? wsUrl : `${wsUrl}\u0000${principal}`;
}
