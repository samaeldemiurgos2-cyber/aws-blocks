// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { type CfnRestApi, EndpointAccessMode, type RestApi, SecurityPolicy } from 'aws-cdk-lib/aws-apigateway';

/**
 * Accept only TLS 1.2 or later on a Regional REST API's default `execute-api`
 * endpoint.
 *
 * A REST API without a security policy gets API Gateway's `TLS_1_0` default,
 * which also accepts TLS 1.0 and 1.1, even when CloudFront or a custom domain
 * sits in front: the `execute-api` hostname stays reachable. CDK's `RestApi`
 * has no prop for the API's own policy (only `DomainName` has one), so this
 * sets it on the CloudFormation resource.
 *
 * The policy is the one the REST door's custom domain uses,
 * `SecurityPolicy_TLS13_1_2_PQ_2025_09`: TLS 1.2 and 1.3 with the cipher suites
 * of the legacy `TLS_1_2` policy, preferring hybrid post-quantum key exchange.
 * An existing API can't move from `TLS_1_0` to the legacy `TLS_1_2`, and an
 * enhanced (`SecurityPolicy_*`) policy needs an endpoint access mode; `BASIC`
 * adds no host-matching check (`STRICT` would). Both properties update in
 * place; API Gateway takes about 15 minutes to apply a policy change and keeps
 * serving requests meanwhile.
 *
 * Regional endpoints only: edge-optimized APIs take a different policy set.
 */
export const requireTls12OnRegionalRestApi = (api: RestApi): void => {
	const cfn = api.node.defaultChild as CfnRestApi;
	cfn.securityPolicy = SecurityPolicy.TLS13_1_2_PQ_2025_09;
	cfn.endpointAccessMode = EndpointAccessMode.BASIC;
};
