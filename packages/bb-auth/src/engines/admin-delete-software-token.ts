// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cognito's `AdminDeleteSoftwareToken` for an SDK that doesn't have it yet.
 *
 * The app's Lambda bundle leaves `@aws-sdk/*` out and loads the copy that the
 * Lambda runtime ships, which can be older than the version this package is
 * built with. `AdminDeleteSoftwareTokenCommand` is in
 * `@aws-sdk/client-cognito-identity-provider` from 3.1120.0; the `nodejs24.x`
 * runtime image ships 3.1105.0, where importing it gives `undefined`.
 *
 * Replace this with the SDK's own command once every supported runtime ships
 * 3.1120.0 or later.
 *
 * Internal — not exported from any package entry.
 *
 * @internal
 */

import { AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider';

const TARGET_HEADER = 'x-amz-target';
const SERVICE = 'AWSCognitoIdentityProviderService';

/** The headers of a serialized request, or `undefined` when it has none. */
function headersOf(request: unknown): Record<string, string> | undefined {
	if (typeof request !== 'object' || request === null || !('headers' in request)) return undefined;
	return request.headers as Record<string, string>;
}

/**
 * `AdminDeleteSoftwareToken` (`{ UserPoolId, Username }`, empty response), sent
 * through whichever SDK client is loaded.
 *
 * Cognito's JSON protocol names the operation only in the `X-Amz-Target`
 * header, and `AdminGetUser` takes the same input, so this is that command with
 * the header changed after serialization and before signing. The client still
 * resolves the endpoint, signs, retries and parses errors. The base command
 * only reads, and a request without the expected header is refused, so an SDK
 * that serializes differently can't make this run another operation.
 *
 * @internal
 */
export class AdminDeleteSoftwareTokenCommand extends AdminGetUserCommand {
	constructor(input: { UserPoolId: string; Username: string }) {
		super(input);
		// The SDK's own logs name the operation that is sent, not the base command.
		this.middlewareStack.add(
			(next, context) => (args) => {
				context.commandName = 'AdminDeleteSoftwareTokenCommand';
				return next(args);
			},
			{ step: 'initialize', priority: 'high', name: 'adminDeleteSoftwareTokenName' },
		);
		this.middlewareStack.add(
			(next) => async (args) => {
				const headers = headersOf(args.request);
				if (headers?.[TARGET_HEADER] !== `${SERVICE}.AdminGetUser`) {
					throw new Error('AdminDeleteSoftwareToken: the AWS SDK did not serialize the request as expected');
				}
				headers[TARGET_HEADER] = `${SERVICE}.AdminDeleteSoftwareToken`;
				return next(args);
			},
			{ step: 'build', name: 'adminDeleteSoftwareTokenTarget' },
		);
	}
}
