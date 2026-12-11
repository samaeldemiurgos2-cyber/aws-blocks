// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { createServerAccessLogBucket } from './server-access-log-bucket.js';

function synth(logRetention: RetentionDays, removalPolicy: cdk.RemovalPolicy): Template {
	const stack = new cdk.Stack(new cdk.App(), 'stack');
	createServerAccessLogBucket(stack, 'logs', { logRetention, removalPolicy }, 'expire-logs');
	return Template.fromStack(stack);
}

test('createServerAccessLogBucket: locks the bucket down and expires logs after the retention', () => {
	const template = synth(RetentionDays.ONE_WEEK, cdk.RemovalPolicy.RETAIN);
	template.hasResourceProperties('AWS::S3::Bucket', {
		PublicAccessBlockConfiguration: {
			BlockPublicAcls: true,
			BlockPublicPolicy: true,
			IgnorePublicAcls: true,
			RestrictPublicBuckets: true,
		},
		BucketEncryption: {
			ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
		},
		LifecycleConfiguration: { Rules: [{ Id: 'expire-logs', ExpirationInDays: 7, Status: 'Enabled' }] },
	});
	template.hasResourceProperties('AWS::S3::BucketPolicy', {
		PolicyDocument: {
			Statement: Match.arrayWith([
				Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
			]),
		},
	});
	template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
	template.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
});

test('createServerAccessLogBucket: INFINITE retention adds no expiry rule', () => {
	const template = synth(RetentionDays.INFINITE, cdk.RemovalPolicy.RETAIN);
	template.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: Match.absent() });
});

test('createServerAccessLogBucket: a destroy removal policy empties the bucket on delete', () => {
	const template = synth(RetentionDays.ONE_WEEK, cdk.RemovalPolicy.DESTROY);
	template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Delete' });
	template.resourceCountIs('Custom::S3AutoDeleteObjects', 1);
});
