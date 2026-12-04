// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { createLambdaHandler } from '@aws-cdk-blocks/core/lambda-handler';

export const handler = createLambdaHandler(() => import('./backend.js'));
