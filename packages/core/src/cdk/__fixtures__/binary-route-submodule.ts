// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Test fixture: a binary RawRoute in a sub-module of the backend module. Like
 * `reexported-namespace.ts`, it is evaluated once per process, so the route is
 * owned by the FIRST backend that imported it.
 */
import { RawRoute } from '../../raw-route.cdk.js';
import { Scope } from '../index.js';

new RawRoute(new Scope('files'), 'upload', {
	method: 'PUT',
	path: '/upload',
	binary: true,
	handler: async () => {},
});
