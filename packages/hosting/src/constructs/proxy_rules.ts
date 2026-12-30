// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The app's rules (redirects, per-pattern response headers) and the static
 * path resolution, as JavaScript source shared by every place that serves
 * them outside the CloudFront door's KVS router:
 *
 * - the asset-proxy Lambdas of the ALB and API Gateway doors, and the ALB
 *   door's API forwarder (Node.js);
 * - the static-asset viewer-request function of the stacked door's CloudFront
 *   edge (CloudFront Functions, JS 2.0).
 *
 * The matching is the edge router's own code (`CF_MATCH_HELPERS`,
 * `redirectRowsJs`, `headerRowsJs` — the same code `cf.redirects` and
 * `cf.headers` ship), so a pattern matches, a wildcard redirect splices its
 * tail, and every matching header rule applies exactly as on the CloudFront
 * door. The emitted source is ES5-style (`var`, `function`), valid in both
 * runtimes.
 *
 * @internal Framework-only.
 */
import { Annotations } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import parseCacheControl from 'parse-cache-control';
import type { DoorHeaderRule, DoorRedirect } from './front_door.js';
import { CF_MATCH_HELPERS, headerRowsJs, REDIRECT_QUERY_JS, redirectRow, redirectRowsJs } from './kvs_router.js';

/** The app's rules, as a proxy applies them. */
export type ProxyRules = {
  /** Redirects, first match wins (`DoorInput.app.redirects`). */
  readonly redirects?: readonly DoorRedirect[];
  /** Per-pattern response headers, every match applies (`DoorInput.app.headers`). */
  readonly headers?: readonly DoorHeaderRule[];
};

/**
 * Static path resolution, as the CloudFront static branch does it:
 * `resolveIndex(uri, spa)` maps an extensionless path to `/index.html` for a
 * single-page app (except under `/.well-known/`), and to its directory index
 * (`/about` → `/about/index.html`) otherwise; a path with an extension is
 * looked up as-is.
 *
 * @internal Framework-only.
 */
export const STATIC_RESOLVE_JS = `function resolveIndex(uri, spa) {
  var seg = uri.substring(uri.lastIndexOf('/') + 1);
  if (spa) {
    return seg.indexOf('.') === -1 && uri.indexOf('/.well-known/') !== 0 ? '/index.html' : uri;
  }
  if (uri.charAt(uri.length - 1) === '/') return uri + 'index.html';
  if (seg.indexOf('.') !== -1) return uri;
  return uri + '/index.html';
}`;

/**
 * The rules as JavaScript source: the pattern matcher and basePath strip
 * (`matchPattern`, `stripBasePath`), {@link STATIC_RESOLVE_JS}, and
 *
 * - `blocksRedirect(uri, qs)` → `{ statusCode, location }` for the first matching
 *   redirect (wildcard tail spliced, the query string `qs` of the request, with
 *   its `?`, added), or `null`;
 * - `blocksHeaders(uri)` → `{ name: value }` from every matching header rule
 *   (names lower-cased; a later rule wins a repeated name).
 *
 * @param rules the app's redirects and header rules.
 * @returns the source, to inline ahead of a handler.
 */
export const proxyRulesJs = (rules: ProxyRules): string => {
  const redirects = JSON.stringify((rules.redirects ?? []).map(redirectRow));
  const headers = JSON.stringify((rules.headers ?? []).map((h) => [h.pattern, h.headers]));
  return `${CF_MATCH_HELPERS}
${REDIRECT_QUERY_JS}
${STATIC_RESOLVE_JS}
var BLOCKS_REDIRECTS = ${redirects};
var BLOCKS_HEADER_RULES = ${headers};
function blocksRedirectResponse(uri, qs) {
${redirectRowsJs('BLOCKS_REDIRECTS', '  ', 'withQuery(dest, qs.substring(1))')}
  return null;
}
function blocksRedirect(uri, qs) {
  var r = blocksRedirectResponse(uri, qs);
  return r ? { statusCode: r.statusCode, location: r.headers.location.value } : null;
}
function blocksHeaders(uri) {
  var response = { headers: {} };
${headerRowsJs('BLOCKS_HEADER_RULES', '  ')}
  var out = {};
  for (var name in response.headers) { out[name] = response.headers[name].value; }
  return out;
}`;
};

/** What a regional door's proxies can't reach, for {@link warnRulesNotApplied}. */
export type UnreachedByProxies = {
  /** The door's name in the message (e.g. `ALB`). */
  readonly door: string;
  /** The app's header rules. */
  readonly headers: readonly DoorHeaderRule[];
  /** Whether the app has error pages. */
  readonly errorPages: boolean;
  /** The server (SSR) is invoked directly, not through a proxy. */
  readonly server: boolean;
  /** Image optimization is invoked directly. */
  readonly image: boolean;
  /** The API is proxied natively (no forwarder Lambda), when the app has one. */
  readonly nativeApi: boolean;
  /** The API is relayed (by a forwarder or natively), when the app has one. */
  readonly api: boolean;
};

/**
 * Warn at synth (`@aws-cdk-blocks/hosting:DoorRulesNotApplied`) naming exactly
 * which of the app's rules a regional door's proxies can't apply: responses
 * the door routes straight to a function or the backend never pass through
 * the asset proxy or the API forwarder, so header rules and error pages don't
 * reach them (the CloudFront door applies both to every response). Redirects
 * are always applied (every redirect source is routed to the asset proxy).
 *
 * @param scope the door construct.
 * @param what what the door's proxies don't reach.
 */
export const warnRulesNotApplied = (scope: IConstruct, what: UnreachedByProxies): void => {
  const notes: string[] = [];
  if (what.headers.length > 0) {
    const missed = [
      what.server ? 'server-rendered (SSR) responses' : undefined,
      what.image ? 'image-optimization responses' : undefined,
      what.nativeApi ? 'API responses (`/cdk-blocks/*` and raw routes)' : undefined,
    ].filter((m): m is string => m !== undefined);
    if (missed.length > 0) {
      notes.push(
        `the ${what.headers.length} per-pattern response-header rule(s) are not applied to ${missed.join(', ')}: ` +
          'the door routes those straight to the function or backend, past the proxies that apply them',
      );
    }
  }
  if (what.errorPages && (what.server || what.api)) {
    const passed = [what.server ? 'the server' : undefined, what.api ? 'the API' : undefined].filter(Boolean).join(' and ');
    notes.push(
      `the error pages are served only for missing static files (404) and S3 failures (500); error responses from ${passed} pass through unchanged`,
    );
  }
  if (notes.length === 0) return;
  Annotations.of(scope).addWarningV2(
    '@aws-cdk-blocks/hosting:DoorRulesNotApplied',
    `${what.door} front door: ${notes.join('; ')}. The CloudFront door (or the stacked door's edge) applies them to every response.`,
  );
};

/** At most this many routes are named in the {@link warnNoEdgeCache} message. */
const NO_EDGE_CACHE_ROUTES_NAMED = 5;

/**
 * Whether a `Cache-Control` value asks a shared cache (a CDN, not the browser)
 * to store the response: `s-maxage` above zero, or `stale-while-revalidate` /
 * `stale-if-error` on a response that is shared-cacheable (`public` or
 * `s-maxage`). `private` or `no-store` rule it out. Directive names are
 * case-insensitive; an unparseable value asks for nothing.
 */
const asksSharedCache = (value: string): boolean => {
  const header = parseCacheControl(value.toLowerCase());
  if (header === null) return false;
  // The typings list only a few directives; the parser returns every one it reads.
  const parsed: Readonly<Record<string, string | number | boolean | undefined>> = { ...header };
  if (parsed.private || parsed['no-store']) return false;
  const sMaxAge = Number.parseInt(String(parsed['s-maxage'] ?? ''), 10);
  if (sMaxAge > 0) return true;
  const shared = parsed.public === true || parsed['s-maxage'] !== undefined;
  return shared && (parsed['stale-while-revalidate'] !== undefined || parsed['stale-if-error'] !== undefined);
};

/**
 * The patterns of the app's header rules whose `Cache-Control` asks a shared
 * cache to store the response (`s-maxage` above zero, or
 * `stale-while-revalidate` / `stale-if-error` on a `public` or `s-maxage`
 * response, and neither `private` nor `no-store`): the edge-cache intent a
 * door without an edge cache drops.
 * The Nitro adapter turns `routeRules` `swr` and `cache.maxAge` into such rules;
 * the Next.js adapter lifts `next.config` `headers()`.
 *
 * @param headers the app's header rules.
 * @returns the matching patterns, in rule order, without duplicates.
 */
export const edgeCacheRoutes = (headers: readonly DoorHeaderRule[]): string[] => {
  const routes = headers
    .filter((rule) =>
      Object.entries(rule.headers).some(
        ([name, value]) => name.toLowerCase() === 'cache-control' && asksSharedCache(value),
      ),
    )
    .map((rule) => rule.pattern);
  return [...new Set(routes)];
};

/**
 * Warn at synth (`@aws-cdk-blocks/hosting:NoEdgeCache`), once per app, when
 * the app asks for edge caching (see {@link edgeCacheRoutes}) behind a door
 * that has no edge cache (the ALB and API Gateway doors). No shared cache
 * stores responses there, so each visitor's requests for those routes reach
 * the server (the browser's own cache still applies to `max-age`; only a
 * server-side cache, such as Nitro's or OpenNext's, spares a render) and the
 * `Cache-Control` reaches the browser unchanged. No warning for an app without
 * such a rule.
 *
 * @param scope the door construct.
 * @param door the door's name in the message (e.g. `ALB`).
 * @param headers the app's header rules.
 */
export const warnNoEdgeCache = (scope: IConstruct, door: string, headers: readonly DoorHeaderRule[]): void => {
  const routes = edgeCacheRoutes(headers);
  if (routes.length === 0) return;
  const named = routes.slice(0, NO_EDGE_CACHE_ROUTES_NAMED).join(', ');
  const more = routes.length > NO_EDGE_CACHE_ROUTES_NAMED ? ` and ${routes.length - NO_EDGE_CACHE_ROUTES_NAMED} more` : '';
  Annotations.of(scope).addWarningV2(
    '@aws-cdk-blocks/hosting:NoEdgeCache',
    `${door} front door has no edge cache: ${named}${more} set a shared-cache Cache-Control ` +
      '(s-maxage, stale-while-revalidate or stale-if-error), but no shared cache stores ' +
      "responses, so each visitor's requests for these routes reach the server (the browser's own cache still applies " +
      'to `max-age`) and the header reaches the browser unchanged. ' +
      "Only server-side caches apply: Nitro's `swr` and `cache` route rules (Hosting's S3 cache; " +
      '`defineCachedEventHandler` too when a route rule turns that cache on, otherwise it caches in memory per ' +
      "instance) and Next.js ISR (OpenNext's incremental cache, unless `incrementalRegeneration: false`); " +
      'other servers render every request. ' +
      'For an edge cache, use the CloudFront door or the stacked door.',
  );
};
