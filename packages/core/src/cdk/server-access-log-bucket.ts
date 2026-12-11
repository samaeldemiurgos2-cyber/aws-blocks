// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** The slice of the stack defaults the log bucket's durability posture follows. */
export interface ServerAccessLogBucketDefaults {
	readonly logRetention: RetentionDays;
	readonly removalPolicy: RemovalPolicy;
}

/**
 * Creates the locked-down bucket that receives S3 server access logs: block all
 * public access, SSE-S3 (S3 cannot deliver logs to an SSE-KMS bucket), TLS-only,
 * and removal and expiry taken from the stack defaults.
 *
 * `RetentionDays` member values are day counts, so they map directly to
 * `Duration.days`. `INFINITE` (9999) omits the expiry rule instead of expiring
 * logs after a spurious 9999 days.
 *
 * `lifecycleRuleId` is required because the id is part of the synthesized
 * template, so each caller keeps its existing one.
 */
export function createServerAccessLogBucket(
	scope: Construct,
	id: string,
	defaults: ServerAccessLogBucketDefaults,
	lifecycleRuleId: string,
): s3.Bucket {
	const lifecycleRules =
		defaults.logRetention === RetentionDays.INFINITE
			? undefined
			: [{ id: lifecycleRuleId, expiration: Duration.days(defaults.logRetention) }];
	return new s3.Bucket(scope, id, {
		blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
		encryption: s3.BucketEncryption.S3_MANAGED,
		enforceSSL: true,
		removalPolicy: defaults.removalPolicy,
		autoDeleteObjects: defaults.removalPolicy === RemovalPolicy.DESTROY,
		lifecycleRules,
	});
}
