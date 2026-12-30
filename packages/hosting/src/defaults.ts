// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared default values for the hosting package.
 */

import { randomUUID } from 'node:crypto';
import { HostingError } from './hosting_error.js';

/**
 * S3 object key for the SSR error page used in CloudFront 5xx error responses.
 */
export const ERROR_PAGE_KEY = '_error.html';

/**
 * S3 object key for the built-in default 404 page. Used for multi-page
 * static sites (`staticAssets.spaFallback === false`) that did NOT emit
 * their own `404.html` and whose user did not supply `errorPages.notFound`.
 * Without it, a missing path on such a site falls through to CloudFront's
 * raw S3-OAC 403 XML body. This mirrors the SSR default error page so all
 * deploy shapes get a branded not-found page instead of a raw error.
 */
export const NOT_FOUND_PAGE_KEY = '_not_found.html';

/**
 * Default port for SSR server processes (Lambda Web Adapter).
 */
export const SSR_DEFAULT_PORT = 3000;

/**
 * Build ID validation pattern: alphanumeric with hyphens, max 64 chars.
 */
export const BUILD_ID_PATTERN = /^[a-zA-Z0-9-]{1,64}$/;

/**
 * Generate CloudFront Function code that prepends the build ID prefix to request URIs.
 * This enables atomic deploys — all assets are stored under `builds/{buildId}/`.
 */
export const generateBuildIdFunctionCode = (buildId: string): string => {
  if (!BUILD_ID_PATTERN.test(buildId)) {
    throw new HostingError('InvalidBuildIdError', {
      message: `Build ID must be alphanumeric with hyphens, max 64 chars. Got: ${buildId}`,
      resolution:
        'Ensure build ID contains only letters, numbers, and hyphens.',
    });
  }
  return `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  // Resolve directory-style and bare paths to <name>/index.html so the
  // S3 origin (REST API, no website-mode auto-resolution) can find them.
  // Triggers when the path ends with "/" or has no file extension.
  if (uri.endsWith('/')) {
    uri = uri + 'index.html';
  } else {
    var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);
    if (lastSegment.indexOf('.') === -1) {
      uri = uri + '/index.html';
    }
  }
  // Prepend build ID prefix for atomic deployment
  request.uri = '/builds/${buildId}' + uri;
  return request;
}`;
};

/**
 * Generate a unique Build ID based on the current timestamp.
 */
export const generateBuildId = (): string => {
  const timestamp = Date.now().toString(36);
  const unique = randomUUID().split('-')[0];
  return `${timestamp}-${unique}`;
};
