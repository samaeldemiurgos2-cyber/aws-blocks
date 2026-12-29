// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * How long CloudFront keeps an idle connection to an origin open for the next
 * request (its default is 5 s, after which the next request pays for a new TCP
 * and TLS handshake).
 *
 * A value must stay below the time the origin itself keeps an idle connection:
 * otherwise CloudFront can send a request on a connection the origin is closing,
 * and it does not retry every method. It must also be at most 60 s, the highest
 * value the oldest supported aws-cdk-lib documents without a quota increase.
 *
 * Lambda function URLs, Web Function endpoints and edge-optimized REST APIs have
 * no documented idle timeout, so their origins keep the 5 s default. So does the
 * API origin of a custom door, which can't tell a regional gateway from an
 * edge-optimized one. S3 origins have no such setting.
 */
import { Duration } from 'aws-cdk-lib';

/** For a REGIONAL API Gateway REST API, whose idle connection timeout is 310 s (fixed). */
export const REST_API_ORIGIN_KEEPALIVE = Duration.seconds(60);

/**
 * For an ALB with the default idle timeout of 60 s: the stacked door's router and
 * the container API balancer. An app that lowers that timeout must keep it above
 * this value: synth doesn't check it, because a raw override or a change made
 * outside CDK isn't readable there.
 */
export const ALB_ORIGIN_KEEPALIVE = Duration.seconds(50);
