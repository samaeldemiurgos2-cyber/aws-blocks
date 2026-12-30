// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `buildHostingPlan` — the service-agnostic core.
 *
 * Turns a framework-agnostic {@link DeployManifest} into a {@link HostingPlan}
 * (origins + route table + policies + release) with ZERO service vocabulary. A
 * built-in front door (CloudFront, ALB, …) consumes the plan and renders it.
 *
 * It imports no `aws-cdk-lib` and no service SDK.
 */
import type { DeployManifest } from '../manifest/types.js';
import { normalizeBasePath, prependBasePath } from '../adapters/shared/basepath.js';
import { buildRouteTable } from './route-table.js';
import type { BackendOrigin, HostingPlan, HeaderRule, Origin, RedirectRule } from './types.js';

/** A URL with a scheme (`https://…`): left as is, never prefixed or slash-collapsed. */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Stand-ins for the app's origin. Both schemes, because `https:/x` is a path on
 * the same host for a page with that scheme and another host for any other.
 */
const APP_ORIGINS = ['https://app.invalid', 'http://app.invalid'];

/** Whether a browser may resolve `destination` to another origin than the app's, or can't parse it. */
const leavesSite = (destination: string): boolean =>
  APP_ORIGINS.some((origin) => !URL.canParse(destination, origin) || new URL(destination, origin).origin !== origin);

/**
 * Whether a redirect leaves out the query string of the request: `dropQuery`
 * when set, else whether the destination is on another site. The query can hold
 * a sign-in code or a token. An absolute URL on the app's own domain counts as
 * another site, because the domain isn't always known at synth.
 *
 * @internal Framework-only.
 */
export const dropsQuery = (r: Pick<RedirectRule, 'destination' | 'dropQuery'>): boolean =>
  r.dropQuery ?? leavesSite(r.destination);

/** Stable origin ids shared by every renderer (a CloudFront behavior, an ALB target, …). */
export const ORIGIN_IDS = {
  static: 'blocks-s3',
  server: 'blocks-server',
  image: 'blocks-image',
} as const;

/** Inputs to {@link buildHostingPlan}. All service-agnostic. */
export type BuildHostingPlanInput = {
  manifest: DeployManifest;
  buildId: string;
  /** Whether the deploy has a server (compute) origin. */
  hasServer: boolean;
  /** Whether an image-optimization origin exists. */
  hasImage: boolean;
  /** apex/www canonical-redirect mode (from the Hosting `domain` config). */
  wwwRedirect?: 'toApex' | 'toWww' | 'none';
  /** Whether cookie-based skew protection is enabled. */
  skewEnabled?: boolean;
  /** Whether the skew build pin is named `__Host-dpl` (`skewProtection.hostPrefix`). */
  skewHostPrefix?: boolean;
  /**
   * Compute names that are Lambda@Edge route functions (OpenNext `runtime:
   * 'edge'`). Excluded from the route table (they get a dedicated behavior).
   */
  edgeTargets?: Set<string>;
  /**
   * Backend/API ingresses the front door should route to same-origin (each
   * namespace → its owning compute). Omit for cross-origin (the client reaches
   * the backend via `BLOCKS_API_URL`). A single `{ namespace: '*' }` entry is
   * the common single-compute same-origin case. See {@link BackendPlan}.
   */
  backendOrigins?: BackendOrigin[];
};

const normalizePattern = (pattern: string, basePath?: string): string => {
  const p = pattern.startsWith('/') ? pattern : `/${pattern}`;
  return prependBasePath(basePath, p);
};

/**
 * Build the service-agnostic {@link HostingPlan} from a manifest.
 *
 * The plan captures the same routing/origin/policy decisions the CloudFront
 * construct makes today, but in neutral form: any adapter can render it. The
 * route entries come from {@link buildRouteTable} (shared with the CloudFront
 * KVS renderer, so classification/coalescing/ordering stay in one place).
 */
export const buildHostingPlan = (input: BuildHostingPlanInput): HostingPlan => {
  const { manifest, buildId, hasServer, hasImage } = input;
  const basePath = manifest.basePath ? normalizeBasePath(manifest.basePath) : undefined;
  const imagePrefix = hasImage ? manifest.imageOptimization?.baseURL : undefined;

  // ── Origins ──
  const origins: Origin[] = [{ id: ORIGIN_IDS.static, kind: 'static' }];
  if (hasServer) origins.push({ id: ORIGIN_IDS.server, kind: 'server' });
  if (hasImage) origins.push({ id: ORIGIN_IDS.image, kind: 'image' });

  // ── Route table (entries + redirects + headers), basePath-resolved ──
  const entries = buildRouteTable({
    manifest,
    hasImage,
    imagePrefix,
    basePath,
    edgeTargets: input.edgeTargets,
    isrActive: hasServer && manifest.cache !== undefined,
  });

  const redirects: RedirectRule[] = (manifest.redirects ?? []).map((r) => {
    const dropQuery = dropsQuery(r);
    return {
      source: prependBasePath(basePath, r.source),
      // An absolute destination (`https://example.org/moved`) is another site's URL, not a path under ours.
      destination: ABSOLUTE_URL.test(r.destination) ? r.destination : prependBasePath(basePath, r.destination),
      statusCode: r.statusCode,
      ...(dropQuery || r.dropQuery === false ? { dropQuery } : {}),
    };
  });

  const headers: HeaderRule[] = (manifest.headers ?? []).map((h) => ({
    pattern: normalizePattern(h.source, basePath),
    headers: h.headers,
  }));

  // ── Backend/API routing (same-origin only; undefined = cross-origin) ──
  const backend =
    input.backendOrigins && input.backendOrigins.length > 0
      ? { origins: input.backendOrigins }
      : undefined;

  return {
    origins,
    routes: { entries, redirects, headers },
    policies: {
      basePath,
      assetPrefix: manifest.assetPrefix,
      imagePrefix,
      spaFallback: manifest.staticAssets.spaFallback === true,
      hasServer,
      wwwRedirect: input.wwwRedirect,
      skewEnabled: input.skewEnabled === true,
      ...(input.skewEnabled === true && input.skewHostPrefix === true ? { skewHostPrefix: true } : {}),
    },
    release: { buildId },
    ...(backend ? { backend } : {}),
  };
};
