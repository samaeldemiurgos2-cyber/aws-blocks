// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateBuildIdFunctionCode } from './defaults.js';

void describe('generateBuildIdFunctionCode', () => {
  void it('rejects a build ID that would nest the S3 prefix', () => {
    assert.throws(() => generateBuildIdFunctionCode('bad/id'), { name: 'InvalidBuildIdError' });
  });
});
