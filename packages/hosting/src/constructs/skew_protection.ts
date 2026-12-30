// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Configuration for cookie-based skew protection.
 *
 * When enabled, CloudFront Functions route returning users to the build
 * they originally started their session on (via a cookie), preventing
 * asset mismatches during rolling deployments.
 */
export type SkewProtectionConfig = {
  enabled: boolean;
  /**
   * How long (in seconds) old-build cookies remain valid.
   * After this period, the user is routed to the latest build.
   * @default 86400 (24 hours)
   */
  maxAge?: number;
  /**
   * Name the build-pin cookie `__Host-dpl` (instead of `__dpl`) and set it
   * with `Secure`; the router reads it under that name only.
   *
   * A browser accepts a `__Host-` cookie only from the exact host, over HTTPS,
   * with `Path=/` and no `Domain`. So when apps are served at sibling
   * addresses under one registrable domain, a page on one of them can't plant
   * a pin that keeps visitors of another on an older build. Every CloudFront
   * door redirects to HTTPS, so the cookie is always `Secure` there.
   *
   * Turning it on (or off) drops existing pins once: a visitor's next HTML
   * page pins them again under the new name.
   *
   * @default false
   */
  hostPrefix?: boolean;
};
