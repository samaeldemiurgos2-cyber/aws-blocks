// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The skew-protection build-pin cookie's names, in one place.
 *
 * The router reads and writes the pin, and the cache-key filter and the SSR
 * cache guard treat it as a non-credential cookie. Each takes the name from
 * here, so turning on `skewProtection.hostPrefix` renames the pin everywhere
 * at once (a guard test fails on a string literal elsewhere).
 */

/** The build-pin cookie's name by default. */
export const SKEW_COOKIE = '__dpl';

/**
 * The build-pin cookie's name with `skewProtection.hostPrefix`. A browser
 * accepts a `__Host-` cookie only from the exact host, over HTTPS, with
 * `Path=/` and no `Domain`, so a page on a sibling subdomain can't plant one.
 */
export const SKEW_COOKIE_HOST = '__Host-dpl';

/**
 * Both names. The cache-key filter and the SSR cache guard reserve both
 * whatever the option says: each only filters names, so the unused one costs
 * nothing, and neither needs to know the option.
 */
export const SKEW_COOKIE_NAMES: readonly string[] = [SKEW_COOKIE, SKEW_COOKIE_HOST];
