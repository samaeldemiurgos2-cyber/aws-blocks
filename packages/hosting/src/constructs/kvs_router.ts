// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * KVS edge router (Tier 3 — the SST model).
 *
 * Replaces per-route CloudFront cache behaviors with ONE default behavior whose
 * viewer-request CloudFront Function reads a route table from a KeyValueStore
 * (KVS) and routes each request to the right origin via
 * `cf.selectRequestOriginById()`. Eliminates the 75-behaviors-per-distribution
 * limit (route table is data, not infrastructure).
 *
 * This module has two halves:
 *   1. {@link buildKvsEntries} — pure function: manifest → KVS key/value map
 *      (the route table, redirects, per-pattern headers, and a metadata blob).
 *      Testable without CDK or a live edge.
 *   2. {@link generateKvsRouterRequestCode} / {@link generateKvsRouterResponseCode}
 *      — the CloudFront Function source (JS 2.0). Build-INDEPENDENT: buildId
 *      and routes live in KVS, so the same function ships every deploy and the
 *      atomic cutover is purely the gated KVS update.
 *
 * KVS limits respected: key ≤512 B, value ≤1 KB, store ≤5 MB. The route /
 * redirect / header tables are packed into ≤1 KB JSON chunks; the metadata
 * blob records the chunk counts so the function reads a known, small number of
 * keys per request.
 */
import type { DeployManifest } from '../manifest/types.js';
import { HostingError } from '../hosting_error.js';
import { VIEWER_IP_JS } from './forwarded_headers.js';
import { buildHostingPlan, dropsQuery } from '../plan/hosting-plan.js';
import { toTerseRows } from '../plan/route-table.js';
import type { HostingPlan, RedirectRule } from '../plan/types.js';
import { SKEW_COOKIE, SKEW_COOKIE_HOST } from './skew_cookie.js';

// The pure routing helpers moved to the service-agnostic plan layer (so every
// front-door adapter shares one implementation). Re-export them here for
// back-compat with existing imports/tests that reference them from this module
// (e.g. cdn_construct's edge-behavior ordering, the coalesceRoutes unit tests).
export { coalesceRoutes, routeSpecificity } from '../plan/route-table.js';

/** Stable origin ids the router selects between (set on the distribution). */
export const ORIGIN_ID = {
  s3: 'blocks-s3',
  server: 'blocks-server',
  image: 'blocks-image',
} as const;

/**
 * The cache-key header that carries a SHA-256 digest (base64url) of the
 * viewer's complete `Accept` value on an image-optimization route (repeated
 * `Accept` fields joined with `,`), or is absent when the viewer sends no
 * `Accept`. The router also sends that joined value to the image origin as its
 * only `Accept` field, so the optimizer negotiates on exactly the value the key
 * covers; the digest keeps the key a fixed size, so a long `Accept` is not
 * forwarded to the origin twice.
 *
 * The router reaches the image origin through the default behavior, so an
 * image request is keyed by the default (SSR) cache policy, which leaves out
 * `Accept` on purpose: browsers send many different `Accept` values for pages,
 * and keying every page on it would split the page cache. Without `Accept` in
 * the image key, the first viewer's format (WebP, AVIF or the source image)
 * would be served to every later viewer of the same URL; CloudFront ignores
 * `Vary`. The value is copied as sent, not reduced to a format: the optimizers
 * negotiate on the whole value (Next.js honours `q=0`, so
 * `image/png,image/webp;q=0` gets the source PNG; IPX tells JPEG and PNG
 * apart), and any reduction that differs from theirs would serve one viewer's
 * cached format to a viewer that rejects it.
 *
 * The router sets this header only on image routes, and only when the
 * distribution keys on it; it then drops a value the viewer sent on every route.
 * `Accept` is kept on image routes even when `cdn.cacheKeyHeaders` lists it
 * (other entries are dropped on shared routes): it is not a credential, and the
 * optimizer needs it.
 */
export const IMAGE_ACCEPT_CACHE_KEY_HEADER = 'x-blocks-image-accept';

/** Route kind markers stored in the KVS route table (kept terse for size). */
type RouteKind = 's' | 'c' | 'i'; // static(S3) | compute(server) | image

/** Max bytes per KVS value (AWS hard limit is 1 KB; stay safely under). */
const MAX_VALUE_BYTES = 900;

type BuildKvsInput = {
  manifest: DeployManifest;
  buildId: string;
  /** Whether the deploy has a server (compute) origin. */
  hasServer: boolean;
  /** Whether an image-optimization origin exists. */
  hasImage: boolean;
  /** Apex/www canonical-redirect mode (from the Hosting `domain` config). */
  wwwRedirect?: 'toApex' | 'toWww' | 'none';
  /**
   * Whether skew protection is enabled. When false the router must NOT honor a
   * `__dpl` build-pin cookie (a leftover cookie from a previously-enabled
   * deploy would otherwise pin a visitor to a now-deleted build → 403).
   */
  skewEnabled?: boolean;
  /**
   * `skewProtection.hostPrefix`: the router reads and stamps the build pin
   * as `__Host-dpl` instead of `__dpl` (KVS meta `skh`, read by both the
   * request and the response function).
   */
  skewHostPrefix?: boolean;
  /**
   * Compute names that are Lambda@Edge route functions (OpenNext `runtime:
   * 'edge'` split bundles, e.g. `edge1`/`edge2`). Routes targeting these are
   * served by a DEDICATED CloudFront cache behavior with the edge function
   * attached (origin-request), which takes precedence over the single default
   * behavior — so they must be EXCLUDED from the KVS route table. Otherwise the
   * router would classify them as compute and send them to the default server
   * Lambda, which does NOT contain the split edge routes → 500.
   */
  edgeTargets?: Set<string>;
  /**
   * Override the max chunks allowed per KVS table (routes/redirects/headers).
   * Defaults to {@link KVS_BUDGET.maxChunksPerTable} (64). Sourced from the
   * `quotas.maxRouteChunks` hosting prop so a very large (e.g.
   * `trailingSlash: true`) site can raise the build-time guard after verifying
   * edge-function headroom. See issue #8.
   */
  maxChunksPerTable?: number;
  /**
   * Cache-key cookie names configured via `cdn.cacheKeyCookies`. On the single
   * default behavior these key EVERY route; the router deletes them on the
   * static and image branches so shared assets keep a shared cache key, while
   * compute (SSR) routes retain them for per-credential keying. Omitted /
   * empty ⇒ no strip step and the `ck` meta key is not emitted.
   */
  cacheKeyCookies?: string[];
  /**
   * Extra cache-key header names configured via `cdn.cacheKeyHeaders`. On the
   * single default behavior these key EVERY route; the router deletes them on
   * the static and image branches (same rationale as {@link cacheKeyCookies})
   * so shared assets keep a shared cache key, while compute (SSR) routes retain
   * them. Names are lowercased + de-duped before emitting. Omitted / empty ⇒ no
   * strip step and the `hh` meta key is not emitted.
   */
  cacheKeyHeaders?: string[];
};

/**
 * Safe per-request read / store-size budget for the edge router. The old
 * per-behavior model failed synth with a clear `TooManyRoutesError` at 75
 * behaviors; collapsing to KVS removed that ceiling but the AWS limits did not
 * disappear — they moved to runtime (KVS store ≤5 MB; CloudFront Functions have
 * a compute-utilization cap, and the router reads chunks sequentially per
 * request). These budgets re-introduce a build-time guard so an oversized route
 * table fails at synth with an actionable error instead of silently 5xx-ing at
 * the edge or failing the KVS write at deploy.
 */
const KVS_BUDGET = {
  /** Hard store ceiling is 5 MB; stay well under to leave headroom. */
  maxStoreBytes: 4.5 * 1024 * 1024,
  /**
   * Max chunks of any one table. The request fn reads meta + (worst case) every
   * route chunk + every redirect chunk per request; the response fn reads every
   * header chunk. 64 chunks (~25 rows each ≈ 1600 rows) is far above the old
   * 75-behavior cap while keeping sequential reads bounded.
   */
  maxChunksPerTable: 64,
} as const;

const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

/**
 * Pack an array of small JSON-serializable rows into ≤MAX_VALUE_BYTES chunks.
 * Returns the chunk values (each a JSON array string).
 */
const chunkRows = (rows: unknown[]): string[] => {
  const chunks: string[] = [];
  let cur: unknown[] = [];
  for (const row of rows) {
    const candidate = JSON.stringify([...cur, row]);
    if (cur.length > 0 && byteLen(candidate) > MAX_VALUE_BYTES) {
      chunks.push(JSON.stringify(cur));
      cur = [row];
    } else {
      cur.push(row);
    }
  }
  if (cur.length > 0) chunks.push(JSON.stringify(cur));
  return chunks;
};

/**
 * Render the KVS key/value map for a deploy from a service-agnostic
 * {@link HostingPlan}. This is the CloudFront RENDERER: it takes the neutral
 * plan (origins + route table + policies + release) the core produced and
 * projects it onto CloudFront's KeyValueStore encoding. Keys:
 *   - `meta`  : metadata blob (buildId, basePath, spaFallback, image prefix,
 *               origin ids, chunk counts).
 *   - `r{n}`  : route-table chunks — JSON `[[pattern, kind], ...]`.
 *   - `d{n}`  : redirect chunks    — JSON `[[source, dest, status], ...]`, with a
 *               fourth element `1` on a redirect that keeps the query string.
 *   - `h{n}`  : header chunks      — JSON `[[pattern, {name:value}], ...]`.
 *
 * @param opts.maxChunksPerTable Override the per-table chunk budget (a
 *   CloudFront-specific concern sourced from the `quotas.maxRouteChunks` prop),
 *   NOT part of the neutral plan.
 * @param opts.cacheKeyCookies Cache-key cookie names (`cdn.cacheKeyCookies`) the
 *   router strips on static + image routes so shared assets keep a shared cache
 *   key; compute routes keep them. CloudFront-specific, NOT part of the plan.
 * @param opts.cacheKeyHeaders Cache-key header names (`cdn.cacheKeyHeaders`),
 *   stripped the same way (lowercased + de-duped). CloudFront-specific.
 */
export const renderKvsEntries = (
  plan: HostingPlan,
  opts: { maxChunksPerTable?: number; cacheKeyCookies?: string[]; cacheKeyHeaders?: string[] } = {},
): Record<string, string> => {
  const { policies, routes, release } = plan;

  // Render the neutral route table into the terse `[pattern, code]` rows the KVS
  // chunker packs (`static→'s'`, `server→'c'`, `image→'i'`). Classification,
  // coalescing, basePath-prefixing, and ordering already happened in the plan
  // layer (shared by every front-door adapter); redirects/headers arrive
  // basePath-resolved.
  const coalesced: [string, RouteKind][] = toTerseRows(routes.entries);

  // The mark is on the rows that keep the query, not on those that drop it:
  // CloudFront updates the function, `meta` and each chunk separately, so the
  // router can read rows of a deploy from before the mark, which must drop it.
  const redirectRows = routes.redirects.map((r) => [
    r.source,
    r.destination,
    r.statusCode,
    ...(dropsQuery(r) ? [] : [1]),
  ]);

  const headerRows: [string, Record<string, string>][] = routes.headers.map(
    (h): [string, Record<string, string>] => [h.pattern, h.headers],
  );

  const routeChunks = chunkRows(coalesced);
  const redirectChunks = chunkRows(redirectRows);
  const headerChunks = chunkRows(headerRows);

  // Cache-key credentials to strip on shared (static/image) routes. On the
  // single default behavior a configured cacheKeyCookies/cacheKeyHeaders would
  // otherwise key every asset per credential; the router deletes these on the
  // static + image branches so shared assets keep a shared key (compute routes
  // keep them). Omitted from meta when nothing is configured, so existing apps'
  // meta blob is unchanged.
  const ck = (opts.cacheKeyCookies ?? []).filter((c) => c.length > 0);
  // Header names are case-INsensitive per HTTP; lowercase + de-dupe so the
  // strip loop matches CloudFront's own casing and never double-lists a name.
  const hh = [
    ...new Set((opts.cacheKeyHeaders ?? []).map((h) => h.toLowerCase())),
  ].filter((h) => h.length > 0);

  const meta = {
    b: release.buildId,
    bp: policies.basePath ?? '',
    spa: policies.spaFallback ? 1 : 0,
    img: policies.imagePrefix ?? '',
    srv: policies.hasServer ? 1 : 0,
    // assetPrefix (Next.js): the router strips this prefix from a static URI
    // before the build-id rewrite so prefixed asset URLs resolve to the same
    // S3 objects as unprefixed ones. Empty string = no prefix.
    aP: policies.assetPrefix ?? '',
    // www↔apex canonical redirect mode ('' = none).
    ww:
      policies.wwwRedirect && policies.wwwRedirect !== 'none'
        ? policies.wwwRedirect
        : '',
    // skew protection on? When 0 the router ignores any `__dpl` build-pin
    // cookie (a stale cookie from a previously-enabled deploy must not pin a
    // visitor to a now-deleted build).
    sk: policies.skewEnabled ? 1 : 0,
    // skew pin named `__Host-dpl` (skewProtection.hostPrefix)? Omitted when off.
    ...(policies.skewHostPrefix ? { skh: 1 } : {}),
    oS3: ORIGIN_ID.s3,
    oSrv: ORIGIN_ID.server,
    oImg: ORIGIN_ID.image,
    rc: routeChunks.length,
    dc: redirectChunks.length,
    hc: headerChunks.length,
    // shared-route credential strip (see `ck`/`hh` note above); omitted empty.
    ...(ck.length ? { ck } : {}),
    ...(hh.length ? { hh } : {}),
  };
  const metaJson = JSON.stringify(meta);
  if (byteLen(metaJson) > 1024) {
    throw new HostingError('KvsMetadataTooLargeError', {
      message: `KVS metadata blob is ${byteLen(metaJson)} bytes, exceeding the 1 KB per-value limit.`,
      resolution:
        'This is unexpected — basePath/imagePrefix are unusually long. File an issue.',
    });
  }

  // ---- build-time budget guard (replaces the old TooManyRoutesError) ----
  // Fail synth with an actionable error if the route/redirect/header tables
  // would exceed a safe KVS store size or per-request read budget, rather than
  // letting it surface as a deploy-time KVS write failure or an edge 5xx.
  const tooManyChunks = Math.max(
    routeChunks.length,
    redirectChunks.length,
    headerChunks.length,
  );
  // Tunable via `quotas.maxRouteChunks` (see issue #8); defaults to 64. Must be
  // a positive integer — a fractional value (e.g. 0.5) is a caller mistake and
  // falls back to the default rather than silently capping between chunk counts.
  const maxChunksPerTable =
    Number.isInteger(opts.maxChunksPerTable) &&
    (opts.maxChunksPerTable ?? 0) > 0
      ? opts.maxChunksPerTable!
      : KVS_BUDGET.maxChunksPerTable;
  if (tooManyChunks > maxChunksPerTable) {
    // Identify which table hit the cap for a targeted error message.
    const culprit =
      redirectChunks.length === tooManyChunks
        ? 'redirects'
        : routeChunks.length === tooManyChunks
          ? 'routes'
          : 'headers';
    throw new HostingError('TooManyRoutesError', {
      message:
        `Edge route table needs ${tooManyChunks} chunks for the ${culprit} table, ` +
        `exceeding the safe per-request read budget of ${maxChunksPerTable}. ` +
        `(Each chunk holds ~25 entries, so the cap is roughly ${maxChunksPerTable * 25} entries.)`,
      resolution:
        (culprit === 'redirects'
          ? 'The most common cause is a `trailingSlash: true` Next.js config ' +
            '— it emits one canonical-form redirect per route, which doubles ' +
            'the redirect count. Consider switching to `trailingSlash: false` ' +
            '(the default), reducing the number of routes, or consolidating ' +
            'redirects into wildcard patterns. '
          : 'Reduce the number of routes/redirects/headers, or consolidate ' +
            'them into wildcard patterns. ') +
        'The KVS edge router reads chunks sequentially per request, so an ' +
        'unbounded table risks the CloudFront Function compute-utilization ' +
        'limit at the edge. If you have measured headroom, raise the ' +
        '`quotas.maxRouteChunks` hosting prop.',
    });
  }

  // Insertion order matters for atomicity: `meta` (which carries the active
  // buildId + chunk counts) MUST be the last key written. The KvKeys handler
  // batches UpdateKeys in ≤50-key groups; if `meta` landed in an early batch a
  // concurrent request could read the new buildId/chunk-counts against
  // still-stale r*/d*/h* chunks mid-deploy.
  const entries: Record<string, string> = {};
  routeChunks.forEach((c, i) => {
    entries[`r${i}`] = c;
  });
  redirectChunks.forEach((c, i) => {
    entries[`d${i}`] = c;
  });
  headerChunks.forEach((c, i) => {
    entries[`h${i}`] = c;
  });
  entries.meta = metaJson; // written last — see note above

  const totalBytes = Object.entries(entries).reduce(
    (sum, [k, v]) => sum + byteLen(k) + byteLen(v),
    0,
  );
  if (totalBytes > KVS_BUDGET.maxStoreBytes) {
    throw new HostingError('RouteTableTooLargeError', {
      message: `Edge route table is ${(totalBytes / 1024 / 1024).toFixed(2)} MB, exceeding the safe KVS store budget of ${(KVS_BUDGET.maxStoreBytes / 1024 / 1024).toFixed(2)} MB.`,
      resolution:
        'Reduce the number of routes/redirects/headers. The CloudFront ' +
        'KeyValueStore hard limit is 5 MB total.',
    });
  }
  return entries;
};

/**
 * Build the KVS key/value map directly from a manifest (+ deploy flags).
 *
 * Thin wrapper over the service-agnostic core: it builds a {@link HostingPlan}
 * and renders it with {@link renderKvsEntries}. Retained as the historical entry
 * point so existing callers/tests are unchanged; new CloudFront code builds the
 * plan explicitly and calls `renderKvsEntries` (so the plan is the single source
 * of routing truth every front-door adapter shares).
 */
export const buildKvsEntries = (input: BuildKvsInput): Record<string, string> =>
  renderKvsEntries(
    buildHostingPlan({
      manifest: input.manifest,
      buildId: input.buildId,
      hasServer: input.hasServer,
      hasImage: input.hasImage,
      wwwRedirect: input.wwwRedirect,
      skewEnabled: input.skewEnabled,
      skewHostPrefix: input.skewHostPrefix,
      edgeTargets: input.edgeTargets,
    }),
    {
      maxChunksPerTable: input.maxChunksPerTable,
      cacheKeyCookies: input.cacheKeyCookies,
      cacheKeyHeaders: input.cacheKeyHeaders,
    },
  );

/**
 * Shared CloudFront-Function helper source, concatenated VERBATIM into BOTH the
 * viewer-request and viewer-response function bodies so there is ONE definition
 * of the KVS reader + the pattern matcher (Finding 7: these used to be copied
 * into each function and `matchPattern` had already diverged — request returned
 * `{tail}` while response returned a boolean — so a fix to one silently desynced
 * the other; Findings 2/3 touched exactly this matcher).
 *
 * Unified on the OBJECT-returning form: `matchPattern` returns `{tail}` on a
 * match else `null`. The request fn reads `.tail` (for wildcard-redirect tail
 * splicing); the response fn only needs a yes/no, and `if (matchPattern(...))`
 * is truthy for the object / falsy for `null`, so the same function serves both.
 *
 * `stripBasePath` is the SINGLE basePath-strip used by every strip site
 * (Finding 8: the strip was reimplemented inline with INCONSISTENT guards — the
 * canonical 308 used `=== bp || startsWith(bp + '/')` but the image/static
 * strips used a bare `indexOf(bp) === 0`, so a false-prefix path like
 * `/myapp-extra` was "inside /myapp" for the strips but not the 308; today the
 * 308 masks it, but the divergent guards are a latent footgun). This helper uses
 * the exact-or-`bp + '/'` boundary everywhere.
 *
 * Plain JS only — no backticks (this is itself inside a template literal) and no
 * `${}` (no interpolation needed). Requires `cf` to be in scope (each generated
 * function declares `import cf from 'cloudfront';` first).
 */
const CF_KVS_HELPERS = `var KVS = cf.kvs();
async function getJson(key, dflt) {
  try { var raw = await KVS.get(key); return JSON.parse(raw); } catch (e) { return dflt; }
}`;

/**
 * JS 2.0 source: `matchPattern(uri, pattern)` = `{ tail }` on a match, else `null`.
 *
 * @internal Framework-only.
 */
export const CF_MATCH_PATTERN_JS = `function matchPattern(uri, pattern) {
  var star = pattern.indexOf('*');
  if (star < 0) return uri === pattern ? { tail: '' } : null;
  // A single trailing '*': prefix match, capturing the tail (used to splice
  // into wildcard redirect destinations).
  if (star === pattern.length - 1) return uri.startsWith(pattern.substring(0, star)) ? { tail: uri.substring(star) } : null;
  // Glob with '*' anywhere: a non-trailing '*' matches one segment (no '/'),
  // a trailing '*' matches the rest. Literal scan (no dynamic RegExp).
  return globMatch(uri, pattern);
}
function globMatch(uri, pattern) {
  var ui = 0, pi = 0;
  while (pi < pattern.length) {
    var pc = pattern.charAt(pi);
    if (pc === '*') {
      var isTrailing = pi === pattern.length - 1;
      pi++;
      if (isTrailing) { return { tail: uri.substring(ui) }; }
      var nextLit = pattern.charAt(pi);
      while (ui < uri.length && uri.charAt(ui) !== nextLit && uri.charAt(ui) !== '/') { ui++; }
      if (ui >= uri.length || uri.charAt(ui) !== nextLit) { return null; }
    } else {
      if (ui >= uri.length || uri.charAt(ui) !== pc) { return null; }
      ui++; pi++;
    }
  }
  return ui === uri.length ? { tail: '' } : null;
}`;

/**
 * JS 2.0 source: `stripBasePath(uri, bp)` = the URI without the basePath.
 *
 * @internal Framework-only.
 */
export const CF_STRIP_BASE_PATH_JS = `function stripBasePath(uri, bp) {
  // Consistent boundary guard: strip ONLY an exact basePath or a 'bp/' prefix,
  // so '/myapp-extra' is NOT treated as under '/myapp'. Empty result → '/'.
  if (!bp) { return uri; }
  if (uri === bp) { return '/'; }
  if (uri.indexOf(bp + '/') === 0) {
    var stripped = uri.substring(bp.length);
    return stripped.length === 0 ? '/' : stripped;
  }
  return uri;
}`;

/**
 * The pattern matcher and basePath strip of {@link SHARED_CF_HELPERS}, without
 * the KVS reader — also shipped by the `cf.redirects` / `cf.headers` functions
 * of a bring-your-own door, so both match a pattern the same way.
 *
 * @internal Framework-only.
 */
export const CF_MATCH_HELPERS = `${CF_MATCH_PATTERN_JS}
${CF_STRIP_BASE_PATH_JS}`;

const SHARED_CF_HELPERS = `${CF_KVS_HELPERS}
${CF_MATCH_HELPERS}`;

/**
 * The request header the viewer-request functions record the viewer's URI in
 * before they rewrite it to the build prefix (`/builds/<buildId>/…`). The
 * viewer-response function sees the rewritten URI, so it matches the app's
 * header rules on this one instead, as the regional doors' proxies match the
 * path the viewer asked for. It is trusted only on a rewritten URI.
 *
 * @internal Framework-only.
 */
export const VIEWER_URI_HEADER = 'x-blocks-viewer-uri';

/**
 * JS 2.0 source: `var uri` = the viewer's URI in a viewer-response function
 * (see {@link VIEWER_URI_HEADER}).
 *
 * @internal Framework-only.
 */
export const VIEWER_URI_JS = `var vu = request.uri.indexOf('/builds/') === 0 && request.headers['${VIEWER_URI_HEADER}'];
  var uri = vu ? vu.value : request.uri;`;

/**
 * JS 2.0 source: `buildQueryString(request)` = the query string of a
 * CloudFront Functions request, as the viewer sent it, with its `?` (`''`
 * without a query). A walk over `request.querystring` would run into the
 * function's compute limit on a long query.
 *
 * @internal Framework-only.
 */
export const CF_QUERY_STRING_JS = `function buildQueryString(request) {
  var q = request.rawQueryString();
  return q ? '?' + q : '';
}`;

/**
 * Most work {@link REDIRECT_QUERY_JS} does to look for the parameters of the
 * destination in the query string of the request: the length of that string
 * times the number of parameters in the destination. Its compute grows with
 * both, and CloudFront answers 503 for a function that uses too much.
 */
const MAX_QUERY_MERGE = 2000;

/**
 * JS 2.0 source: `withQuery(dest, q)` = a redirect destination with the query
 * string of the request (`a=1`, or none) added, before any `#`. For a key in
 * both only the request's values are kept, as in Nitro. Keys are compared
 * decoded. A malformed escape anywhere in the request's query leaves that query
 * undecoded, so a key it sends with an escape is not recognised and both values
 * are kept. Above {@link MAX_QUERY_MERGE} both values are kept too. Needed by
 * {@link redirectRowsJs}.
 *
 * No loop over the request's parameters, for the same compute limit: the query
 * is decoded as a whole, with the escapes of `%`, `&` and `=` kept.
 *
 * @internal Framework-only.
 */
export const REDIRECT_QUERY_JS = `function plain(q) {
  q = q.split('+').join(' ');
  if (q.indexOf('%') < 0) return q;
  ['25', '26', '3D', '3d'].forEach(e => { q = q.split('%' + e).join('%25' + e.toUpperCase()); });
  try { return decodeURIComponent(q); } catch (e) { return q; }
}
function withQuery(dest, q) {
  if (!q) return dest;
  var d = dest.split('#'), i = d[0].indexOf('?') + 1;
  if (!i) d[0] += '?' + q;
  else {
    var own = d[0].slice(i), keys = plain(own).split('&');
    own = own.split('&');
    var sent = q.length * own.length > ${MAX_QUERY_MERGE} ? '' : '&' + plain(q).split('&').join('=&') + '=';
    d[0] = d[0].slice(0, i) + own.filter((p, n) => p && sent.indexOf('&' + keys[n].split('=')[0] + '=') < 0).concat(q).join('&');
  }
  return d.join('#');
}`;

/**
 * A redirect as the row of a door that carries its rules inline: `[source,
 * destination, status]`, plus `1` when the query string of the request is
 * dropped.
 *
 * @internal Framework-only.
 */
export const redirectRow = (r: RedirectRule): (string | number)[] => [
  r.source,
  r.destination,
  r.statusCode,
  ...(dropsQuery(r) ? [1] : []),
];

/**
 * The first-match redirect over a `[[source, destination, status], …]` rows
 * array (JS 2.0 source): returns the redirect response from the enclosing
 * function. Shared by the edge router (per KVS chunk) and `cf.redirects`.
 *
 * A wildcard destination (trailing `*`) gets the captured tail spliced in.
 * The guard is on the DESTINATION shape, not on the tail being truthy: an
 * exact hit on a wildcard prefix (request `/old/` against source `/old/*`)
 * yields tail `''`, and a truthiness guard would skip the splice and leak the
 * literal `*` into `Location` (`/new/*`). The emitted code carries no
 * comments: it ships inside the CloudFront Function, under its 10 KB limit.
 *
 * A spliced destination that isn't absolute stays on the site: leading
 * slashes, backslashes and whitespace (browsers drop tab, CR and LF) collapse
 * to one slash, so the captured tail of `/old//evil.example` (or
 * `/old/\\evil.example`, `/old/%09/evil.example` once decoded) never yields a
 * protocol-relative `Location: //evil.example`, which a browser follows
 * off-site; and a bare `*` destination never turns a tail such as
 * `https://evil.example` into an absolute URL (it becomes
 * `/https://evil.example`). An absolute destination (`https://example.org/*`)
 * is spliced as written. Every door emits the same rows code, so a
 * redirect gives the same `Location` on each.
 *
 * The query string of the request is added to the destination, unless the row
 * drops it.
 *
 * @param rows the JS expression holding the rows.
 * @param indent the indentation of the emitted lines.
 * @param withQuery the JS expression for `dest` with the query string of the request, evaluated only on a match (see {@link REDIRECT_QUERY_JS}). Omit it when every row drops the query.
 * @param mark how a row says so: `'drop'`, a fourth item drops the query ({@link redirectRow}); `'keep'`, a fourth item keeps it (the KVS rows); `'status'`, 100 added to its status drops it.
 * @internal Framework-only.
 */
export const redirectRowsJs = (rows: string, indent: string, withQuery?: string, mark: 'drop' | 'keep' | 'status' = 'drop'): string =>
  [
    `for (var j = 0, r; (r = ${rows}[j]); j++) {`,
    '  var m = matchPattern(uri, r[0]);',
    '  if (m) {',
    '    var dest = r[1];',
    "    if (dest.charAt(dest.length - 1) === '*') {",
    "      var abs = /^[a-z][a-z0-9+.-]*:/i.test(dest);",
    "      dest = dest.substring(0, dest.length - 1) + (m.tail || '');",
    "      if (!abs) { var t = dest.replace(/^[\\/\\\\\\s]+/, ''); if (t !== dest || /^[a-z][a-z0-9+.-]*:/i.test(t)) dest = '/' + t; }",
    '    }',
    ...(withQuery ? [`    if (${{ drop: '!r[3]', keep: 'r[3]', status: 'r[2] < 400' }[mark]}) dest = ${withQuery};`] : []),
    `    return { statusCode: r[2]${mark === 'status' ? ' % 100 + 300' : ''}, statusDescription: 'Redirect', headers: { location: { value: dest } } };`,
    '  }',
    '}',
  ]
    .map((line) => indent + line)
    .join('\n');

/**
 * Apply every matching `[[pattern, { name: value }], …]` header rule to
 * `response` (JS 2.0 source). Shared by the edge router (per KVS chunk) and
 * `cf.headers`.
 *
 * @param rows the JS expression holding the rows.
 * @param indent the indentation of the emitted lines.
 * @internal Framework-only.
 */
export const headerRowsJs = (rows: string, indent: string): string =>
  [
    `for (var j = 0; j < ${rows}.length; j++) {`,
    `  if (matchPattern(uri, ${rows}[j][0])) {`,
    `    var hdrs = ${rows}[j][1];`,
    '    for (var name in hdrs) { response.headers[name.toLowerCase()] = { value: hdrs[name] }; }',
    '  }',
    '}',
  ]
    .map((line) => indent + line)
    .join('\n');

/**
 * Viewer-request CloudFront Function (JS 2.0). Reads the route table + metadata
 * from the associated KVS, evaluates redirects → basePath → origin selection →
 * URI rewrite. Build-independent (everything build-specific is in KVS).
 *
 * Pattern match semantics preserved from the per-behavior model:
 *   - exact (`/old-page`) and suffix-wildcard (`/old/*`, captured tail).
 *   - directory-index (`/about` → `/about/index.html`) for non-SPA.
 *   - SPA fallback (`/index.html`) for extensionless non-`.well-known` paths.
 *   - basePath canonical 308 + strip on static; kept on compute.
 *   - static → `/builds/<buildId>/` prefix; compute keeps URI + x-forwarded-host.
 *   - HTML documents resolve from the CURRENT build (never a pinned `__dpl`
 *     cookie build) so HTML, the response-stamped cookie, and the HTML's
 *     content-hashed assets always agree on one generation (issue #245).
 *
 * Issue #245 rationale (returning-visitor blank page): the viewer-RESPONSE
 * function stamps `__dpl = meta.b` (the current build) on every HTML response.
 * If the viewer-request function honored the cookie for HTML too, a returning
 * visitor holding an old `__dpl` would be served the OLD build's HTML while
 * their cookie advanced to the new build; the old HTML's content-hashed assets
 * (which exist only under the old `builds/<id>/` prefix) would then rewrite to
 * the new build prefix and 404 → a blank page. So HTML always resolves from
 * `meta.b`, applied AFTER the SPA/directory-index fallback (which rewrites
 * extensionless routes to `.../index.html`, so the `.html` suffix check covers
 * the SPA shell too). Assets keep honoring the cookie so an already-loaded page
 * stays consistent (old prefixes are retained via `prune: false`) until the
 * next HTML navigation lands the visitor on the current build.
 *
 * Caveat: an in-session HTML *partial* fetch (HTMX, Turbo Frames, etc.) whose
 * URI ends in `.html` also lands on the current build rather than the visitor's
 * cookie build — a deliberate departure from the assets-honor-the-cookie rule,
 * since these are treated as HTML documents. Acceptable for the targeted apps
 * (a partial is fetched fresh, not a build-pinned content-hashed asset).
 *
 * The suffix test is `uri.slice(-5) === '.html'`, NOT
 * `uri.lastIndexOf('.html') === uri.length - 5`: for a 4-char non-HTML URI like
 * `/x.y` the latter compares `-1 === -1` (true) and would wrongly force that
 * asset onto the current build, skipping its `__dpl` pin — the exact #245 bug,
 * inverted. `slice(-5)` on a <5-char string returns the whole string, never `.html`.
 *
 * No `meta` (the route table has not reached this edge yet, or the KVS read
 * failed) answers `503` with `Cache-Control: no-store` and `Retry-After`, and
 * selects no origin, rather than forwarding the request unchanged. It runs before
 * every routing step, so it also covers the `/builds/` short-circuit (step 0), the
 * redirects, the basePath 308 and the route-table scan, which all read `meta`. On
 * a first deploy the distribution serves for tens of seconds before the gated
 * KvKeys write, which then takes seconds to propagate. An unchanged request
 * reaches the default S3 origin at the bucket root: `/` is answered
 * `200 application/xml` instead of the site's page, cacheable for the default
 * behavior's TTL, and every other path is a missing key. A response generated
 * here is never cached, so the site serves normally once `meta` arrives.
 *
 * assetPrefix (step 2) is stripped BEFORE the basePath 308. Next.js does NOT
 * prefix assetPrefix with basePath: with basePath='/app' and
 * assetPrefix='/cdn-static' the browser fetches /cdn-static/_next/static/*
 * (no /app). assetPrefix is an ALTERNATIVE asset prefix, not additive with
 * basePath. So the router strips the assetPrefix and, when a basePath is also
 * set, RE-MAPS the asset into the basePath form (/cdn-static/_next/* ->
 * /app/_next/*). That puts it in the exact shape a normal (no-assetPrefix)
 * basePath asset already has, so it matches the basePath-prefixed route table,
 * the basePath 308 does NOT fire (it is now under basePath), and the static
 * branch (4c) strips basePath back off before the build-id rewrite. Ordering
 * matters: if the basePath 308 ran first it would see /cdn-static/... (not
 * under /app) and 308 to /app/cdn-static/... -> 404 -> the browser rejects the
 * HTML 404 as a non-executable script.
 *
 * The basePath canonical 308 (step 2b) MUST preserve the query string: e.g.
 * /_next/image?url=...&w=64 redirecting to /app/_next/image WITHOUT the query
 * hits the image optimizer with no url param -> 400 "url parameter is
 * required" (and any ?ms=/?tag= API param is likewise lost). It mirrors the www
 * 301 and appends the rebuilt query string.
 *
 * Origin selection (step 3) also tries the trailing-slash-normalized form, so a
 * route stored as exact '/about' still matches a '/about/' request (the old
 * per-behavior model emitted derived bare-path behaviors for this; here it
 * normalizes at match time). Without this, '/about/' would miss and default to
 * the SSR origin on compute deploys, re-rendering a page that should be served
 * statically from S3.
 *
 * The image-opt origin (step 4a) strips basePath first. The image optimizer
 * (Next /_next/image, Nuxt IPX /_ipx) parses the source path relative to its OWN
 * base (e.g. IPX baseURL '/_ipx'), so a deployed basePath like '/myapp' must be
 * removed: otherwise the optimizer sees '/myapp/_ipx/...', fails to match its
 * prefix, and 404s. (Mirrors the static branch's basePath strip.)
 *
 * On image routes (step 4a) the router joins the viewer's `Accept` fields with
 * `,` and sends that value as the only `Accept` field, read before the
 * credential strip so a `cacheKeyHeaders` entry for `Accept` doesn't remove it:
 * an origin that reads one field (the IPX adapter reads API Gateway's
 * `headers`, which keeps only the last) negotiates on the whole value. With
 * `imageAcceptKey` set, it also writes a SHA-256 digest of that same value into
 * {@link IMAGE_ACCEPT_CACHE_KEY_HEADER}, and deletes a viewer-sent value of that
 * header on every route first. Without it the router leaves that header alone,
 * so an app that keys pages on a header of the same name through
 * `cacheKeyHeaders` keeps its cache key.
 *
 * On the static origin (step 4c) the `__dpl` skew cookie is honored only when
 * skew protection is enabled: a stale `__dpl` from a previously-enabled deploy
 * must not pin a visitor to a deleted build.
 *
 * NOTE: this function source ships to CloudFront, which enforces a 10 KB code
 * limit — keep in-function comments to one-line step labels (the rationale
 * lives here in the JSDoc, which does NOT ship).
 */
export const generateKvsRouterRequestCode = (
  opts: {
    /** Write the image cache key ({@link IMAGE_ACCEPT_CACHE_KEY_HEADER}) on image routes. Default: false. */
    readonly imageAcceptKey?: boolean;
  } = {},
): string => `import cf from 'cloudfront';
${opts.imageAcceptKey ? "import crypto from 'crypto';\n" : ''}${SHARED_CF_HELPERS}
${CF_QUERY_STRING_JS}
${REDIRECT_QUERY_JS}
function stripCred(request, meta) {
  var ck = meta.ck; if (ck) for (var i = 0; i < ck.length; i++) delete request.cookies[ck[i]];
  var hh = meta.hh; if (hh) for (var j = 0; j < hh.length; j++) delete request.headers[hh[j]];
}
async function handler(event) {
  var request = event.request;
  var uri = request.uri;
${opts.imageAcceptKey ? `  delete request.headers['${IMAGE_ACCEPT_CACHE_KEY_HEADER}'];\n` : ''}  var meta = await getJson('meta', null);
  if (!meta) { return { statusCode: 503, statusDescription: 'Service Unavailable', headers: { 'cache-control': { value: 'no-store' }, 'retry-after': { value: '5' } } }; }

  // 0. Already-prefixed asset fetches (CloudFront custom-error responses
  // re-request /builds/<id>/<page> through this same behavior). Send straight
  // to S3 with no re-prefix / no redirect / no rewrite.
  if (uri.indexOf('/builds/') === 0) {
    delete request.headers['x-blocks-viewer-uri'];
    stripCred(request, meta);
    cf.selectRequestOriginById(meta.oS3);
    return request;
  }
  if (meta.hc) request.headers['x-blocks-viewer-uri'] = { value: uri };

  // 0b. www <-> apex canonical 301 (runs before everything else).
  if (meta.ww) {
    var host = request.headers.host && request.headers.host.value;
    var qs = buildQueryString(request);
    if (meta.ww === 'toApex' && host && host.indexOf('www.') === 0) {
      return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: 'https://' + host.substring(4) + uri + qs } } };
    }
    if (meta.ww === 'toWww' && host && host.indexOf('www.') !== 0) {
      return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: 'https://www.' + host + uri + qs } } };
    }
  }

  // 1. redirects (chunked, first match wins)
  for (var di = 0; di < meta.dc; di++) {
    var drows = await getJson('d' + di, []);
${redirectRowsJs('drows', '    ', 'withQuery(dest, request.rawQueryString())', 'keep')}
  }

  var bp = meta.bp;

  // 2. assetPrefix strip + re-map under basePath; BEFORE the 308 (see JSDoc).
  if (meta.aP && (uri === meta.aP || uri.indexOf(meta.aP + '/') === 0)) {
    uri = uri.substring(meta.aP.length);
    if (uri.length === 0) { uri = '/'; }
    if (bp && uri !== bp && uri.indexOf(bp + '/') !== 0) {
      uri = uri === '/' ? bp + '/' : bp + uri;
    }
  }

  // 2b. basePath canonical 308; keeps the query string (see JSDoc).
  if (bp) {
    if (uri !== bp && uri.indexOf(bp + '/') !== 0) {
      var target = uri === '/' ? bp + '/' : bp + uri;
      return { statusCode: 308, statusDescription: 'Permanent Redirect', headers: { location: { value: target + buildQueryString(request) } } };
    }
  }

  // 3. origin selection: first route-table match, also on the URI without its trailing slash (see JSDoc).
  var altUri = (uri.length > 1 && uri.charAt(uri.length - 1) === '/')
    ? uri.substring(0, uri.length - 1)
    : null;
  var kind = null;
  for (var ri = 0; ri < meta.rc && kind === null; ri++) {
    var rrows = await getJson('r' + ri, []);
    for (var k = 0; k < rrows.length; k++) {
      if (matchPattern(uri, rrows[k][0]) || (altUri !== null && matchPattern(altUri, rrows[k][0]))) {
        kind = rrows[k][1]; break;
      }
    }
  }
  // Default: server if present, else static (S3).
  if (kind === null) { kind = meta.srv ? 'c' : 's'; }

  // static/image routes share a cache key: drop credential cache-key entries.
  // Accept is read first: the image branch needs it even if it is one of them.
  var ac = request.headers.accept;
  if (kind !== 'c') { stripCred(request, meta); }

  // 4a. image-opt origin — strip basePath, then keep URI (no build-id prefix; see JSDoc).
  if (kind === 'i') {
    uri = stripBasePath(uri, bp);
    request.uri = uri;
    if (ac) {
      ac = ac.multiValue ? ac.multiValue.map(function(v){ return v.value; }).join(',') : ac.value;
      request.headers.accept = { value: ac };
${
      opts.imageAcceptKey
        ? `      request.headers['${IMAGE_ACCEPT_CACHE_KEY_HEADER}'] = { value: crypto.createHash('sha256').update(ac).digest('base64url') };
`
        : ''
    }    }
    cf.selectRequestOriginById(meta.oImg);
    return request;
  }
  // 4b. compute/server origin — keep URI, set x-forwarded-host + viewer IP, select server.
  if (kind === 'c') {
    cf.selectRequestOriginById(meta.oSrv);
    var host = request.headers.host ? request.headers.host.value : undefined;
    if (host) { request.headers['x-forwarded-host'] = { value: host }; }
    ${VIEWER_IP_JS}
    return request;
  }
  // 4c. static origin (S3): basePath strip → directory-index/SPA → build-id
  // prefix. (assetPrefix was already stripped up front in step 2b.)
  cf.selectRequestOriginById(meta.oS3);
  uri = stripBasePath(uri, bp);
  // build-id: the valid __dpl skew cookie when skew protection is on, else meta.b (see JSDoc).
  var buildId = meta.b;
  if (meta.sk) {
    var cookie = request.cookies[meta.skh ? '${SKEW_COOKIE_HOST}' : '${SKEW_COOKIE}'];
    if (cookie) { var v = cookie.value; if (/^[a-zA-Z0-9-]{1,64}$/.test(v)) { buildId = v; } }
  }
  if (meta.spa) {
    var seg = uri.substring(uri.lastIndexOf('/') + 1);
    if (seg.indexOf('.') === -1 && uri.indexOf('/.well-known/') !== 0) { uri = '/index.html'; }
  } else {
    if (uri.charAt(uri.length - 1) === '/') {
      uri = uri + 'index.html';
    } else {
      var seg2 = uri.substring(uri.lastIndexOf('/') + 1);
      if (seg2.indexOf('.') === -1) { uri = uri + '/index.html'; }
    }
  }
  // HTML always resolves from the current build; assets honor __dpl (see #245 in JSDoc).
  if (uri.slice(-5) === '.html') { buildId = meta.b; }
  request.uri = '/builds/' + buildId + uri;
  return request;
}`;

/**
 * Viewer-request guard for the sentinel behaviors (`/__blocks_origin_server/*`,
 * `/__blocks_origin_image/*`). Those behaviors exist ONLY so CDK materializes
 * the server/image origins + their OAC — the KVS router reaches the origins via
 * `selectRequestOriginById`, never via these patterns. A direct client request
 * to a sentinel path would otherwise hit the SSR Lambda (without the router's
 * x-forwarded-host injection) or the image origin, bypassing all routing — a
 * foot-gun / SSRF-ish surface. This guard 403s any such request.
 */
export const generateSentinelGuardCode = (): string => `function handler(event) {
  return {
    statusCode: 403,
    statusDescription: 'Forbidden',
    headers: { 'content-type': { value: 'text/plain' } },
    body: 'Forbidden'
  };
}`;

/**
 * Viewer-request CloudFront Function for the Lambda@Edge route behaviors
 * (`runtime: 'edge'`) when a basePath is configured.
 *
 * OpenNext compiles each edge bundle's internal route table basePath-RELATIVE
 * (e.g. `_ROUTES=[{regex:["^/edge$"]}]`, `["^/api/edge$"]`) and matches it
 * against the FULL request path. Under a deployed basePath the dedicated edge
 * behavior forwards `/app/edge`, which the bundle's `^/edge$` regex does not
 * match → it throws `No route found` → CloudFront returns 503. The KVS router
 * already strips basePath before forwarding to the static/image/compute
 * origins; the edge behaviors bypass the KVS router (they have their own
 * behavior), so they need the same strip here, at viewer-request, before the
 * Lambda@Edge origin-request function runs.
 *
 * The basePath is BAKED INTO the function source (not read from KVS) because
 * this runs on a dedicated edge behavior that never consults the KVS router.
 * Generated only when basePath is set; behaviors without a basePath attach no
 * such function. A bare `${basePath}` (no trailing segment) maps to `/`.
 */
export const generateEdgeBasePathStripCode = (basePath: string): string => {
  const bp = JSON.stringify(basePath);
  return `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var bp = ${bp};
  if (uri === bp) {
    request.uri = '/';
  } else if (uri.indexOf(bp + '/') === 0) {
    request.uri = uri.substring(bp.length);
  }
  return request;
}`;
};

/**
 * Viewer-response CloudFront Function (JS 2.0). Two jobs:
 *   1. Skew protection: set `__dpl` cookie to the active buildId on successful
 *      HTML responses (status-gated, per the original semantics). A `304 Not
 *      Modified` carries no `Content-Type`, so a 304 for a static HTML
 *      document (the request fn rewrote its URI to `/builds/<id>/….html`) is
 *      stamped too: HTML is revalidated rather than re-downloaded, and without
 *      this a repeat visit would never move the cookie to a new build.
 *   2. Per-pattern response headers: apply the manifest's `headers[]` rules by
 *      matching the request URI against the header table in KVS (the
 *      single-behavior replacement for per-pattern ResponseHeadersPolicies).
 *
 * With `skewProtection.hostPrefix` (KVS meta `skh`) the pin is `__Host-dpl`
 * and carries `Secure`, so a sibling subdomain can't plant it. The name is
 * read from the same KVS meta as the request function's, not baked in at
 * synth: the two functions deploy separately, and a toggle that reached one
 * before the other would stamp a name the other doesn't read, leaving a stale
 * pin in force. Through `meta.skh` the switch is a single KVS write.
 *
 * @param skewMaxAge cookie Max-Age in seconds; 0 disables the cookie set.
 */
export const generateKvsRouterResponseCode = (skewMaxAge: number): string => `import cf from 'cloudfront';
${SHARED_CF_HELPERS}
async function handler(event) {
  var request = event.request;
  var response = event.response;
  ${VIEWER_URI_JS}
  var meta = await getJson('meta', null);
  if (!meta) { return response; }

  // per-pattern headers
  for (var hi = 0; hi < meta.hc; hi++) {
    var hrows = await getJson('h' + hi, []);
${headerRowsJs('hrows', '    ')}
  }

  // skew-protection cookie (status-gated, HTML only)
  ${
    skewMaxAge > 0
      ? `if (response.statusCode < 400) {
    var ct = response.headers['content-type'] ? response.headers['content-type'].value : '';
    if (ct.indexOf('text/html') >= 0 || (response.statusCode === 304 && request.uri.slice(-5) === '.html')) {
      response.cookies[meta.skh ? '${SKEW_COOKIE_HOST}' : '${SKEW_COOKIE}'] = { value: meta.b, attributes: (meta.skh ? 'Secure; ' : '') + 'Path=/; SameSite=Lax; Max-Age=${skewMaxAge}' };
    }
  }`
      : `// skew cookie disabled`
  }
  return response;
}`;
