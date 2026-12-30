// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { Construct } from 'constructs';
import { Duration } from 'aws-cdk-lib';
import {
  HeadersFrameOption,
  HeadersReferrerPolicy,
  type IResponseHeadersPolicy,
  ResponseHeadersPolicy,
} from 'aws-cdk-lib/aws-cloudfront';

// ---- Public types ----

/**
 * Props for the security headers factory function.
 */
export type SecurityHeadersProps = {
  /** Custom Content-Security-Policy header value. If not set, a restrictive default is used. */
  contentSecurityPolicy?: string;
  /**
   * Origin response headers CloudFront removes before the response reaches the
   * viewer. Unlike a viewer-response function, a response headers policy also
   * applies to 4xx/5xx origin responses.
   */
  removeHeaders?: string[];
};

// ---- Factory function ----

/**
 * Default Content-Security-Policy value.
 * Allows 'unsafe-inline' for script/style (needed for Next.js inline scripts),
 * wss: for AppSync subscriptions, and data: for images/fonts.
 * Does NOT include 'unsafe-eval'.
 */
const DEFAULT_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https: wss:; media-src 'self'; object-src 'none'; frame-ancestors 'self'";

/**
 * Create a CloudFront ResponseHeadersPolicy with security headers.
 *
 * Includes HSTS (2 years, preload), X-Content-Type-Options, X-Frame-Options,
 * XSS-Protection, Referrer-Policy, and a Content-Security-Policy.
 */
export const createSecurityHeadersPolicy = (
  scope: Construct,
  id: string,
  props?: SecurityHeadersProps,
): ResponseHeadersPolicy => {
  return new ResponseHeadersPolicy(scope, id, {
    securityHeadersBehavior: {
      strictTransportSecurity: {
        accessControlMaxAge: Duration.days(730),
        includeSubdomains: true,
        preload: true,
        override: true,
      },
      contentTypeOptions: { override: true },
      frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: true },
      xssProtection: { protection: true, modeBlock: true, override: true },
      referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      // Forcing override:true on the default CSP would silently strip
      // per-request nonces emitted by SSR frameworks (e.g. Next.js Server
      // Components), breaking inline scripts. Only override when the user
      // explicitly supplied a CSP; let the origin's CSP win otherwise.
      contentSecurityPolicy: {
        contentSecurityPolicy: props?.contentSecurityPolicy ?? DEFAULT_CSP,
        override: props?.contentSecurityPolicy !== undefined,
      },
    },
    ...(props?.removeHeaders?.length ? { removeHeaders: props.removeHeaders } : {}),
  });
};

/**
 * A ResponseHeadersPolicy with exactly the AWS-managed `SecurityHeadersPolicy`
 * configuration (`ResponseHeadersPolicy.SECURITY_HEADERS`) plus
 * `removeHeaders`. Managed policies can't be extended, so this is the way to
 * strip an origin header while keeping the default security headers
 * byte-for-byte — notably with NO Content-Security-Policy, unlike
 * {@link createSecurityHeadersPolicy}. Counts against the account's response
 * headers policy quota, so create it only when something must be removed.
 */
const createManagedEquivalentSecurityHeadersPolicy = (
  scope: Construct,
  id: string,
  removeHeaders: string[],
): ResponseHeadersPolicy =>
  new ResponseHeadersPolicy(scope, id, {
    comment: 'Managed SecurityHeadersPolicy settings + removed origin headers',
    securityHeadersBehavior: {
      strictTransportSecurity: { accessControlMaxAge: Duration.seconds(31536000), override: false },
      contentTypeOptions: { override: true },
      frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: false },
      xssProtection: { protection: true, modeBlock: true, override: false },
      referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: false },
    },
    removeHeaders,
  });

/**
 * The security-headers policy a CloudFront distribution gets when the app
 * brings no policy of its own. The CloudFront door and the stacked door's edge
 * both use it, so an app's headers get the same treatment behind either:
 *
 * - with a `contentSecurityPolicy`: {@link createSecurityHeadersPolicy};
 * - with origin headers to remove: {@link createManagedEquivalentSecurityHeadersPolicy};
 * - otherwise the AWS-managed `SecurityHeadersPolicy`, which consumes no
 *   response headers policy quota. It adds `Strict-Transport-Security`,
 *   `X-Frame-Options`, `X-XSS-Protection` and `Referrer-Policy` only when the
 *   origin sent none (a server-set header of the same name wins), and always
 *   sets `X-Content-Type-Options: nosniff`. It sets no Content-Security-Policy:
 *   frameworks emit their own, and a blanket one would conflict.
 */
export const defaultSecurityHeadersPolicy = (
  scope: Construct,
  id: string,
  opts: { contentSecurityPolicy?: string; removeHeaders?: string[] } = {},
): IResponseHeadersPolicy => {
  const removeHeaders = opts.removeHeaders ?? [];
  if (opts.contentSecurityPolicy) {
    return createSecurityHeadersPolicy(scope, id, {
      contentSecurityPolicy: opts.contentSecurityPolicy,
      removeHeaders,
    });
  }
  if (removeHeaders.length > 0) {
    return createManagedEquivalentSecurityHeadersPolicy(scope, id, removeHeaders);
  }
  return ResponseHeadersPolicy.SECURITY_HEADERS;
};
