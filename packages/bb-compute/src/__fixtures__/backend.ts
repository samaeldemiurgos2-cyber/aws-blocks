// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { ApiNamespace, Scope } from '@aws-cdk-blocks/core';

export const api = new ApiNamespace(new Scope('app'), 'api', () => ({
	async ping() {
		return 'pong';
	},
}));
