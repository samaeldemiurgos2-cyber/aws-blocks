// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Astro adapter — works for any Astro 4+ project (`output: 'static' |
 * 'server' | 'hybrid'`). Reads the user's `astro.config.{ts,mjs,js}`
 * with jiti (no source-text scanning), inspects the post-build `dist/`
 * tree, and emits a framework-agnostic DeployManifest.
 *
 * The L3 construct never knows the project is Astro — it sees compute
 * resources, route patterns, and static-asset directories.
 *
 * Inputs read from the project:
 *   - `package.json`          → astro version (≥ 4.0)
 *   - `astro.config.{ts,mjs,js}` → output mode, trailingSlash, image config
 *   - `dist/`                 → static-only output
 *   - `dist/client/` + `dist/server/entry.mjs` → server / hybrid output
 *
 * SSR runtime: server / hybrid builds run via the Lambda Web Adapter
 * fronting `@astrojs/node`'s standalone HTTP server. The L3 attaches
 * the LWA layer for `compute.type === 'http-server'` automatically.
 *
 * Transparent build: when the user has not wired `@astrojs/node`
 * themselves, the adapter materialises a hidden config-bridge that
 * imports the user's config and force-merges `output: 'server'` +
 * `adapter: node({ mode: 'standalone' })`. The bridge is removed after
 * build (success or failure). When the user already configured
 * `@astrojs/node`, their adapter and config are kept, and the bridge
 * only makes the build bundle the app's dependencies into the server
 * output, because the Lambda zip ships `dist/` without `node_modules`.
 * Any other user-configured adapter is built from the user's config
 * as-is.
 *
 * Both bridges add a build-only Vite plugin that writes a sentinel file
 * next to the bridge. A build that exits 0 without it ran without the
 * bridge config (a build command that drops `--config`), and fails synth.
 * A user `@astrojs/node` in `middleware` mode fails synth too: its server
 * entry starts no server.
 */
import { spawn } from './spawn.js';
import { appBuildEnv } from './shared/app_build_env.js';
import { normalizeBasePath } from './shared/basepath.js';
import { emitTrailingSlashRedirects } from './shared/trailing_slash.js';
import { warnIfVercelCron } from './shared/feature_warnings.js';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import fg from 'fast-glob';
import semver from 'semver';
import { createJiti } from 'jiti';
import { getProjectPackageInfo, projectHasPackage } from './shared/package_info.js';
import { HostingError } from '../hosting_error.js';
import { FRAMEWORK_COMPUTE_RUNTIME } from '../framework_runtime.js';
import { type ComputeArch, targetComputeArch } from './shared/compute_target.js';
import { SHARP_VERSION_RANGE, hasPatchedLinuxSharp } from './shared/sharp.js';
import type { DeployManifest, Redirect, RemotePattern, RouteBehavior } from '../manifest/types.js';
import { buildProfile, shouldSkipBuild } from './shared/build_profile.js';

export type AstroAdapterOptions = {
  /** Project root directory (absolute). */
  projectDir: string;
  /**
   * Skip running the build command. Useful for tests and when the
   * caller has already produced `dist/`.
   */
  skipBuild?: boolean;
  /**
   * Override the build command. Defaults to `npm run build` when the
   * user's `package.json` defines a `build` script, falling back to
   * `npx astro build`.
   *
   * When the build runs through a config bridge, `-- --config <bridge>` is
   * appended to this command and to `npm run build`, so a command given here
   * must pass arguments after `--` on to `astro build`. The `npx astro build`
   * fallback gets `--config <bridge>` without `--`, because Astro ignores
   * options after `--`.
   */
  buildCommand?: string[];
  /**
   * Maximum request body size (bytes) Astro will accept before throwing.
   * Default: 20 MB — matches Lambda Function URL's response-stream
   * payload ceiling. Set to `Infinity` or `0` to opt out (not
   * recommended; oversized requests then fail mid-stream at the
   * platform boundary instead of with a clean 413).
   *
   * Applies when the adapter wires `@astrojs/node` for the app. An app
   * that configures `@astrojs/node` itself keeps its own adapter
   * options, and this value is not applied to it.
   */
  bodySizeLimit?: number;
};

/** 20 MB — Lambda Function URL response-stream payload ceiling. */
const DEFAULT_BODY_SIZE_LIMIT_BYTES = 20 * 1024 * 1024;

/** SSR Lambda port (the standalone server reads `PORT` env). */
const ASTRO_SERVER_PORT = 3000;

/** Bridge files live here, hidden from the user. */
const BRIDGE_DIR_REL = path.posix.join('.hosting', 'astro');
const BRIDGE_CONFIG_FILE = 'config-bridge.mjs';
/**
 * Written next to the bridge by its Vite plugin when a build loads the
 * bridge config. A build command that drops `--config` leaves it missing.
 */
const BRIDGE_SENTINEL_FILE = 'bundled';
/**
 * Written by the bundling bridge's plugin with the `mode` the user's
 * `@astrojs/node` (10 or later) is built with. Those versions pass their
 * options through the virtual module {@link ASTRO_NODE_CONFIG_MODULE_ID}
 * rather than writing them into `dist/server/entry.mjs`.
 */
const BRIDGE_NODE_MODE_FILE = 'node-mode';
/** Resolved id of `@astrojs/node`'s options module (10 or later). */
const ASTRO_NODE_CONFIG_MODULE_ID = '\0virtual:astro-node:config';

/**
 * `@astrojs/node` major made for each Astro major. An Astro major that isn't
 * listed gets `latest` (see {@link astroNodeSpec}).
 */
const ASTROJS_NODE_MAJOR: Record<number, number | undefined> = { 4: 8, 5: 9, 6: 10, 7: 11 };

/**
 * Astro versions (`below`, per major) on which every `@astrojs/node` release
 * that runs lacks security fixes, although an Astro update within the major
 * brings a release that has them. `update` raises both minimums, because pnpm
 * keeps an installed version that a wider range accepts.
 *
 * The peer ranges don't show it for Astro 6 and 7: from 10.0.3 on
 * `@astrojs/node` can't build below Astro 6.0.7, and from 11.1.3 on its server
 * crashes at start below Astro 7.2.3, which added `app.getLogger`.
 */
const ASTRO_WITHOUT_FIXES: Record<number, { below: string; update: string } | undefined> = {
  5: { below: '5.17.3', update: 'astro@^5.17.3 @astrojs/node@^9.5.4' },
  6: { below: '6.0.7', update: 'astro@^6.4.0 @astrojs/node@^10.1.4' },
  7: { below: '7.2.3', update: 'astro@^7.5.0 @astrojs/node@^11.2.0' },
};

/** Their peer range accepts Astro 6.3, but they can't build below Astro 6.4.0. */
const ASTROJS_NODE_NEEDS_ASTRO_6_4 = '>=10.1.2 <11';

/** Releases covered by GHSA-r3h5-4585-7x3w; GHSA-qh8j-hqjv-7m4x covers 11.1.2 and older. */
const ASTROJS_NODE_WITH_ADVISORY = '<=11.1.11';

/**
 * `sharp` version installed into the SSR bundle for Astro's default image
 * service (`/_image`). Matches the range the IPX image-opt bundle uses so
 * both image paths ship the same native libvips. See installSharpForAstroSsr.
 * Both read the shared {@link SHARP_VERSION_RANGE}, which also carries the
 * security floor (GHSA-wq5f-xc86-pv6w).
 */
const ASTRO_SHARP_VERSION = SHARP_VERSION_RANGE;

/**
 * Verified Astro version range. Exported for the X.1 cross-adapter
 * version-pin test that asserts CI doesn't ship with the adapters
 * outside their verified ranges.
 *
 * "Verified" here means **believed compatible** (the adapter's
 * assumptions about `dist/` layout and the `@astrojs/node` bridge hold
 * across this range), NOT "actively tested against every release in
 * the range." We exercise the current major + the previous one; the
 * upper bound is the next major we have NOT validated. Bump it only
 * after confirming a new major actually works — widening it
 * speculatively (e.g. `<7.0.0` while 6.x doesn't even exist yet) makes
 * the documented compatibility claim wider than what we've checked.
 *
 * Note this constant is advisory: the runtime hard floor is enforced
 * separately by `assertAstroVersion` (rejects < 4.0). This range is
 * consumed by the X.1 cross-adapter version-pin test, which asserts it
 * stays a parseable range with an explicit upper bound.
 */
export const VERIFIED_ASTRO_RANGE = '>=4.0.0 <8.0.0';

/**
 * Lambda Web Adapter exec wrapper. The LWA's `/opt/bootstrap` runs
 * `$_HANDLER` as a child process — without a `node` shebang, bash
 * would parse `entry.mjs` as shell, so we wrap in `run.sh`.
 */
const RUN_SH_FILENAME = 'run.sh';
const RUN_SH_SOURCE = `#!/bin/sh
cd "$(dirname "$0")"
if [ -x /var/lang/bin/node ]; then
  exec /var/lang/bin/node entry.mjs
fi
exec node entry.mjs
`;

/**
 * Run the Astro adapter pipeline.
 * @param options - adapter configuration
 * @returns the generated DeployManifest
 */
export const astroAdapter = (options: AstroAdapterOptions): DeployManifest => {
  const { projectDir, buildCommand } = options;
  // Reuse a finished build when the deploy profile asks for it (see `shouldSkipBuild`).
  const skipBuild = shouldSkipBuild(options.skipBuild, () => fs.existsSync(path.join(projectDir, 'dist')));
  const bodySizeLimit = options.bodySizeLimit ?? DEFAULT_BODY_SIZE_LIMIT_BYTES;

  const astroVersion = assertAstroVersion(projectDir);

  // Load the user's config BEFORE the build — we need the output mode
  // to decide whether the bridge should run, and so the post-build
  // probes know which directory shape to expect.
  const config = loadAstroConfig(projectDir);
  const userOutput: AstroOutput =
    (config.output as AstroOutput | undefined) ?? 'static';
  const trailingSlash: AstroTrailingSlash =
    (config.trailingSlash as AstroTrailingSlash | undefined) ?? 'ignore';
  const liftedRedirects = liftAstroRedirects(config, projectDir);
  const basePath = normalizeBasePath(
    typeof config.base === 'string' ? config.base : undefined,
  );

  // The user's own `@astrojs/node` stays, in any output mode (a `static`
  // config with an adapter still emits a server for its on-demand
  // pages). Its build must bundle the app's dependencies like the
  // transparent build does: only `dist/` is uploaded, so an import the
  // build leaves pointing at `node_modules` crashes the server at start.
  // `@astrojs/node` is the name that adapter registers its integration under.
  const userNodeAdapter = config.adapter?.name === '@astrojs/node';
  // The `mode` the user's `@astrojs/node` (10 or later) was built with, as
  // the bundling bridge recorded it. Older versions write it into
  // `dist/server/entry.mjs`, which is read after the build instead.
  let builtNodeMode: string | undefined;

  if (!skipBuild) {
    // Bridge-decision: only honor a user adapter when it's wired in
    // astro.config (`adapter:` field). Checking `node_modules` alone is
    // unreliable — `@astrojs/node` can land there from a prior install
    // or as a transitive dep, and trusting that signal silently skips
    // the bridge on configs that have no adapter wired, producing the
    // canonical `[NoAdapterInstalled]` build crash.
    const userConfiguredAdapter = config.adapter !== undefined;
    const useBridge = userOutput !== 'static' && !userConfiguredAdapter;
    let bridge: AstroBridge | undefined;
    if (useBridge) {
      bridge = installAstroBridge(projectDir, astroVersion, { adapter: 'node', bodySizeLimit });
    } else if (userNodeAdapter) {
      bridge = installAstroBridge(projectDir, astroVersion, { adapter: 'user' });
    } else if (userOutput !== 'static') {
      process.stderr.write(
        '✨ Detected user-configured adapter in astro.config; using user config as-is.\n',
      );
    }
    try {
      const cmd = runAstroBuild(projectDir, astroVersion, buildCommand, bridge?.mode);
      if (bridge) {
        // A build command that drops `--config` builds the app's own config
        // and exits 0, and its server would fail at start once deployed,
        // unless that config already bundles the dependencies itself.
        const outcome = bridge.outcome();
        const appBundlesItself = bridge.mode === 'user' && config.vite?.ssr?.noExternal === true;
        if (!outcome.applied && !appBundlesItself) {
          throw bridgeNotAppliedError(cmd, buildCommand !== undefined && buildCommand.length > 0);
        }
        builtNodeMode = outcome.nodeMode;
      }
    } finally {
      bridge?.cleanup();
    }
  }

  // Final output mode: trust the user's astro.config. If they declared
  // server/hybrid, the build MUST produce dist/server/entry.mjs — even
  // if the bridge wasn't used (because they wired @astrojs/node
  // themselves and broke it, or skipBuild was set incorrectly).
  // Static-only configs may still get a server bundle if the bridge
  // ran (skipBuild=false), but downgrading from server→static would
  // hide configuration mistakes; keep the user's declared mode.
  const distDir = path.join(projectDir, 'dist');
  const clientDir = path.join(distDir, 'client');
  const serverDir = path.join(distDir, 'server');
  const serverEntry = path.join(serverDir, 'entry.mjs');
  const output: AstroOutput =
    userOutput === 'static' && fs.existsSync(serverEntry)
      ? 'server'
      : userOutput;

  if (output === 'static') {
    if (!directoryHasFiles(distDir)) {
      throw buildOutputMissingError(distDir, 'static');
    }
  } else {
    ensureSsrBuildOutput(clientDir, serverDir, serverEntry, output);
    if (!skipBuild && (userNodeAdapter || config.adapter === undefined)) {
      // Read again: installing @astrojs/node can also update Astro.
      assertAstroNodeStarts(projectDir, assertAstroVersion(projectDir));
    }
    if (userNodeAdapter && (builtNodeMode ?? readAstroNodeEntryMode(serverEntry)) === 'middleware') {
      throw nodeMiddlewareModeError();
    }
  }

  const manifest: DeployManifest =
    output === 'static'
      ? buildStaticManifest(distDir)
      : buildSsrManifest({
          distDir,
          clientDir,
          serverDir,
          output,
          pagesDir: path.join(resolveSrcDir(projectDir, config.srcDir), 'pages'),
        });

  // Astro's `/_image` endpoint runs INSIDE the SSR Lambda (no separate image
  // Lambda — see buildSsrManifest note). Astro's default image service is
  // `sharp`, which does `await import('sharp')` at runtime and needs the
  // native linux-x64 binary. The Vite SSR build (`noExternal`) can't bundle a
  // native `.node` module, so unless we ship sharp the app is forced onto the
  // `noop` passthrough service — which emits `content-type: image/null` and
  // never resizes (issue #3). Install a linux-x64 sharp into the server
  // bundle's node_modules AFTER the build so the runtime import resolves.
  // Skipped for static output (no SSR Lambda) and when the app explicitly
  // opted out of the sharp service (noop/passthrough/custom).
  if (output !== 'static' && !skipBuild && astroUsesSharpService(config)) {
    installSharpForAstroSsr(serverDir);
    // Astro core fetches a remote image source with `redirect: "manual"` and
    // throws on any 3xx, so an allowlisted host that 302-redirects to its CDN
    // (e.g. picsum.photos → fastly) makes `/_image` 500. Patch the built
    // server bundle to FOLLOW redirects — but re-validate every hop's host
    // against the same `image.domains`/`remotePatterns` allowlist, so a
    // redirect can't bounce past the allowlist (SSRF-safe).
    patchAstroRemoteImageRedirects(serverDir);
  }

  // Lift the user's astro.config `redirects:` table out of the SSR
  // Lambda and onto the CloudFront viewer-request Function. Dynamic sources
  // are translated to the doors' `/*` form or left to Astro's router (see
  // `liftAstroRedirects`).
  //
  // No count cap: under KVS edge routing redirects are DATA (chunked `d{n}`
  // KVS entries the viewer-request function reads at runtime), not literals
  // inlined into the function source — so the old 10 KB-CloudFront-Function
  // code limit that motivated the cap no longer applies. The authoritative
  // bound is the KVS store/chunk budget enforced centrally in
  // `renderKvsEntries` (kvs_router.ts), which throws a friendly
  // `TooManyRoutesError` / `RouteTableTooLargeError` if the tables genuinely
  // exceed the safe per-request read budget.
  if (liftedRedirects.length > 0) {
    manifest.redirects = liftedRedirects;
  }

  // Trailing-slash canonical redirects. Append AFTER user-declared lifts
  // so explicit redirects win the precedence in the CF Function.
  if (trailingSlash !== 'ignore') {
    const staticPaths = collectStaticPathsForRedirects(
      output === 'static' ? distDir : clientDir,
    );
    const tsRedirects = emitTrailingSlashRedirects(
      staticPaths,
      trailingSlash as 'always' | 'never',
    );
    if (tsRedirects.length > 0) {
      const existing = manifest.redirects ?? [];
      manifest.redirects = [...existing, ...tsRedirects];
    }
  }

  if (basePath) {
    manifest.basePath = basePath;
    process.stderr.write(
      `🔗 Detected Astro base=${basePath}; CloudFront behaviors will be prefixed.\n`,
    );
  }

  // Warn (don't fail) when a vercel.json declares crons — the hosting
  // architecture wires no scheduler, so they would silently never fire.
  // (Astro has no native cron/WebSocket server feature to detect; client-only
  // WebSocket usage works fine.)
  warnIfVercelCron(projectDir);

  // Pre-compressed sibling cleanup — CloudFront re-compresses on the
  // edge based on `Accept-Encoding`; serving the build's `.gz`/`.br`
  // copies as if they were originals breaks negotiation.
  const staticDir = manifest.staticAssets.directory;
  if (fs.existsSync(staticDir)) {
    const compressed = fg.sync('**/*.{gz,br,zst}', {
      cwd: staticDir,
      absolute: true,
      caseSensitiveMatch: false,
    });
    for (const f of compressed) fs.rmSync(f);
  }

  // Note: Injecting config files into server bundles is an integration-layer
  // concern, not an adapter concern. If a consumer needs files copied into
  // Lambda bundles, handle it in the orchestration layer that calls the adapter.
  if (output !== 'static') {
    writeRunShWrapper(serverDir);
    // Defensive: a previous tool (or an older adapter version) may have
    // left `dist/node_modules/` behind. Astro's build does not write
    // there, so anything present is unbundled and would balloon the
    // Lambda zip past the 250 MB unzipped limit.
    const strayNodeModules = path.join(distDir, 'node_modules');
    if (fs.existsSync(strayNodeModules)) {
      fs.rmSync(strayNodeModules, { recursive: true, force: true });
    }
  }

  // No image function (`skipImageOptimization`): the door answers `/_image`
  // itself, so record the allowlist it redirects remote sources to.
  if (buildProfile().skipImageOptimization) {
    const sources = astroImageRemoteSources(config);
    if (sources) manifest.imageRemoteSources = sources;
  }

  return manifest;
};

// ---- internal types ----

type AstroOutput = 'static' | 'server' | 'hybrid';
type AstroTrailingSlash = 'always' | 'never' | 'ignore';

type AstroConfigShape = {
  output?: AstroOutput;
  trailingSlash?: AstroTrailingSlash;
  base?: string;
  /**
   * The user's adapter integration if they wired one themselves.
   * The bridge only treats the user as having a "user-configured"
   * adapter when this field is set — checking node_modules alone is
   * unreliable because `@astrojs/node` can land in node_modules from a
   * prior install or as a transitive dep without ever being wired in
   * astro.config. Its `name` tells `@astrojs/node` from any other
   * adapter.
   */
  adapter?: { name?: string };
  image?: {
    domains?: string[];
    remotePatterns?: unknown;
    dangerouslyAllowSVG?: boolean;
    minimumCacheTTL?: number;
    /**
     * The image service. Astro's DEFAULT (unset) is the `sharp` service,
     * which needs the native `sharp` binary at runtime. We read the
     * `entrypoint` to decide whether the SSR Lambda must ship sharp — see
     * {@link astroUsesSharpService}.
     */
    service?: { entrypoint?: string; config?: unknown };
  };
  /**
   * The project's source directory (default `./src`). Its `pages/` folder is
   * checked before a `public/` folder is routed to S3 as a whole (see
   * {@link publicFileRoutes}).
   */
  srcDir?: string | URL;
  /** Read for `ssr.noExternal`: `true` means the app's own build bundles its dependencies. */
  vite?: { ssr?: { noExternal?: unknown } };
};

/**
 * Astro's remote image allowlist (`image.domains`, `image.remotePatterns`),
 * keeping only well-formed entries. A pattern with no `hostname` allows any
 * host in Astro, so it is recorded as hostname `'**'` (any host).
 *
 * @param config the loaded astro.config.
 * @returns the allowlist, or `undefined` when it is empty.
 */
/** The allowlist hostname that matches any host. */
const ANY_IMAGE_HOST = '**';

const astroImageRemoteSources = (config: AstroConfigShape): DeployManifest['imageRemoteSources'] => {
  const domains = (config.image?.domains ?? []).filter((d): d is string => typeof d === 'string' && d.length > 0);
  const patterns: RemotePattern[] = [];
  const raw: unknown = config.image?.remotePatterns;
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== 'object') continue;
    const { protocol, hostname, port, pathname }: Record<string, unknown> = { ...entry };
    if (hostname !== undefined && (typeof hostname !== 'string' || !hostname)) continue;
    patterns.push({
      hostname: hostname ?? ANY_IMAGE_HOST,
      ...(protocol === 'http' || protocol === 'https' ? { protocol } : {}),
      ...(typeof port === 'string' ? { port } : {}),
      ...(typeof pathname === 'string' ? { pathname } : {}),
    });
  }
  if (domains.length === 0 && patterns.length === 0) return undefined;
  return { ...(domains.length ? { domains } : {}), ...(patterns.length ? { remotePatterns: patterns } : {}) };
};

// ---- pipeline steps ----

/** @returns the installed Astro version */
const assertAstroVersion = (projectDir: string): string => {
  // Read the version from `node_modules/astro/package.json` rather than
  // the project's own `package.json` spec range. This matters when:
  //   - the user declared `^4.0.0` but never ran `npm install` (no
  //     astro on disk → fail closed),
  //   - the spec is a non-semver string like `workspace:*`, `latest`,
  //     `file:../fork` (semver.coerce returned `null` before, blocking
  //     legitimate users),
  //   - the installed version drifted from the spec range and the
  //     user is on an older Astro than the declaration claims.
  const info = getProjectPackageInfo('astro', projectDir);
  const version = info?.version;
  if (!version || !semver.gte(version, '4.0.0')) {
    throw new HostingError('UnsupportedAstroVersionError', {
      message: `Astro 4.0+ is required; ${
        version ? `installed version is ${version}` : 'astro is not installed'
      }.`,
      resolution:
        'Run `npm install astro@latest` (or your package manager equivalent). ' +
        'If you are on Astro 3.x, follow the upgrade guide at https://docs.astro.build/en/upgrade-astro/.',
    });
  }
  return version;
};

const userHasAstroJsNode = (projectDir: string): boolean =>
  projectHasPackage('@astrojs/node', projectDir);

/**
 * What the config bridge changes for the build:
 *   - `node`: the app wired no adapter, so the bridge sets `output: 'server'`
 *     and `@astrojs/node` standalone, and bundles the app's dependencies.
 *   - `user`: the app wired `@astrojs/node` itself, so the bridge keeps the
 *     app's config and only bundles the app's dependencies.
 */
type AstroBridgeMode =
  | { adapter: 'node'; bodySizeLimit: number }
  | { adapter: 'user' };

/** What the bridge's Vite plugin recorded during the build. */
type AstroBridgeOutcome = {
  /** A Vite build loaded the bridge config: its plugin wrote the sentinel. */
  applied: boolean;
  /** `mode` of the user's `@astrojs/node` 10 or later (`user` bridge only). */
  nodeMode: string | undefined;
};

type AstroBridge = {
  mode: AstroBridgeMode['adapter'];
  /** Read before `cleanup`, which removes what the plugin wrote. */
  outcome: () => AstroBridgeOutcome;
  cleanup: () => void;
};

const installAstroBridge = (
  projectDir: string,
  astroVersion: string,
  mode: AstroBridgeMode,
): AstroBridge => {
  const userConfigPath = findAstroConfigPath(projectDir);
  if (!userConfigPath) {
    throw new HostingError('AstroConfigNotFoundError', {
      message: `No astro.config.{mjs,ts,mts,cjs,js} found in ${projectDir}.`,
      resolution:
        'Add an astro.config.mjs (with at least `output: "server"`) at the project root, ' +
        'or install @astrojs/node yourself and configure it in your astro.config.',
    });
  }

  const bridgeDir = path.join(projectDir, BRIDGE_DIR_REL);
  const parentDir = path.dirname(bridgeDir);
  const createdParentDir = !fs.existsSync(parentDir);
  const createdBridgeDir = !fs.existsSync(bridgeDir);

  fs.mkdirSync(bridgeDir, { recursive: true });
  const sentinelPath = path.join(bridgeDir, BRIDGE_SENTINEL_FILE);
  const nodeModePath = path.join(bridgeDir, BRIDGE_NODE_MODE_FILE);
  // Left behind by an earlier build whose cleanup failed, they would make
  // this build look applied.
  fs.rmSync(sentinelPath, { force: true });
  fs.rmSync(nodeModePath, { force: true });

  // Forward-slash relative path from `<projectDir>/.hosting/astro/`
  // back to the user's config; works on both POSIX and Windows because
  // ESM resolves URLs, not native paths.
  const userConfigRelative = path.posix.join(
    '..',
    '..',
    path.basename(userConfigPath),
  );
  fs.writeFileSync(
    path.join(bridgeDir, BRIDGE_CONFIG_FILE),
    mode.adapter === 'node'
      ? buildBridgeConfigSource(userConfigRelative, mode.bodySizeLimit, sentinelPath)
      : buildBundlingBridgeConfigSource(userConfigRelative, sentinelPath, nodeModePath),
    'utf-8',
  );

  if (mode.adapter === 'node') {
    installAstroJsNode(projectDir, astroVersion);
    process.stderr.write(
      '✨ Installed Astro bridge (transparent build)\n',
    );
  } else {
    process.stderr.write(
      '✨ Detected @astrojs/node in astro.config; keeping it and bundling the ' +
        "app's dependencies into the server output for this build.\n",
    );
  }

  const outcome = (): AstroBridgeOutcome => ({
    applied: fs.existsSync(sentinelPath),
    nodeMode: fs.existsSync(nodeModePath) ? fs.readFileSync(nodeModePath, 'utf-8') : undefined,
  });

  const cleanup = (): void => {
    try {
      for (const file of [BRIDGE_CONFIG_FILE, BRIDGE_SENTINEL_FILE, BRIDGE_NODE_MODE_FILE]) {
        fs.rmSync(path.join(bridgeDir, file), { force: true });
      }
      if (createdBridgeDir && fs.existsSync(bridgeDir)) {
        if (fs.readdirSync(bridgeDir).length === 0) fs.rmdirSync(bridgeDir);
      }
      if (createdParentDir && fs.existsSync(parentDir)) {
        if (fs.readdirSync(parentDir).length === 0) fs.rmdirSync(parentDir);
      }
    } catch {
      // Best-effort cleanup; a leftover bridge directory shouldn't fail the deploy.
    }
  };

  return { mode: mode.adapter, outcome, cleanup };
};

/**
 * Detect the package manager in use by checking for a lockfile.
 * pnpm and yarn (especially yarn-berry) write lockfiles in shapes
 * incompatible with `npm install`; running npm against a pnpm/yarn
 * project corrupts the lockfile and confuses the next `pnpm install` /
 * `yarn install` run, breaking the user's regular dev loop.
 *
 * Order matters: we check pnpm before yarn before npm because pnpm
 * projects sometimes carry a stale `package-lock.json` from a prior
 * tool. Bun ships its own lockfile shape (`bun.lock` or binary
 * `bun.lockb`); we treat that as bun.
 *
 * Return shape: { command, args } so the caller can spawn directly.
 * The package spec carries a version or range (e.g. `@astrojs/node@^9`);
 * each manager's CLI accepts that same form.
 */
type PackageManagerInstall = {
  command: 'pnpm' | 'yarn' | 'bun' | 'npm';
  args: string[];
};

const detectPackageManagerInstallCommand = (
  projectDir: string,
  packageSpec: string,
): PackageManagerInstall => {
  const has = (file: string): boolean =>
    fs.existsSync(path.join(projectDir, file));
  // For an exact version, npm saves `^version` otherwise, and so does pnpm
  // over a caret range that is already in package.json. A later install
  // without a lockfile could then pick a release that rejects the app's Astro.
  const saveExact = /@\d/.test(packageSpec) ? ['--save-exact'] : [];
  if (has('pnpm-lock.yaml')) {
    return {
      command: 'pnpm',
      args: ['add', '--silent', ...saveExact, packageSpec],
    };
  }
  if (has('yarn.lock')) {
    return {
      command: 'yarn',
      args: ['add', '--silent', packageSpec],
    };
  }
  if (has('bun.lockb') || has('bun.lock')) {
    return {
      command: 'bun',
      args: ['add', packageSpec],
    };
  }
  // npm default. `--save` is the npm default since v5; we keep it
  // explicit for clarity vs. the prior `--no-save` form.
  return {
    command: 'npm',
    args: [
      'install',
      '--save',
      '--no-audit',
      '--no-fund',
      '--silent',
      ...saveExact,
      packageSpec,
    ],
  };
};

/** The install command as the user should type it: with its output visible. */
const installCommandText = ({ command, args }: PackageManagerInstall): string =>
  [command, ...args.filter((arg) => arg !== '--silent')].join(' ');

const acceptsAstro = (peerRange: string, astroVersion: string): boolean =>
  semver.satisfies(astroVersion, peerRange, { includePrerelease: true });

const lacksFixes = (astroVersion: string): boolean => {
  const entry = ASTRO_WITHOUT_FIXES[semver.major(astroVersion)];
  return entry !== undefined && semver.lt(astroVersion, entry.below);
};

/** The command that updates Astro and `@astrojs/node` within the installed Astro major, if one is known. */
const astroUpdateCommand = (projectDir: string, astroVersion: string): string =>
  installCommandText(
    detectPackageManagerInstallCommand(
      projectDir,
      ASTRO_WITHOUT_FIXES[semver.major(astroVersion)]?.update ?? 'astro@latest @astrojs/node@latest',
    ),
  );

/** Why Hosting installs no `@astrojs/node` for the installed Astro. */
const noAstroNodeReason = (astroVersion: string): string =>
  lacksFixes(astroVersion)
    ? `The @astrojs/node releases that support the installed Astro ${astroVersion} lack security fixes ` +
      `that a newer Astro ${semver.major(astroVersion)} brings`
    : `No @astrojs/node release accepts the installed Astro ${astroVersion}`;

/**
 * Package spec of the newest `@astrojs/node` that runs on the installed Astro,
 * or `undefined` when there is none or it {@link lacksFixes}.
 *
 * The Astro major alone doesn't decide it: a minor or patch release of
 * `@astrojs/node` can raise its minimum Astro version. `npm view` reads the
 * ranges with the app's own `.npmrc` (registry, credentials, proxy).
 */
const astroNodeSpec = (projectDir: string, astroVersion: string): string | undefined => {
  const major = ASTROJS_NODE_MAJOR[semver.major(astroVersion)];
  const majorSpec = `@astrojs/node@${major ? `^${major}` : 'latest'}`;
  // The newest 9.x runs on Astro 5.7 and later, also outside its peer range.
  // npm updates Astro when package.json allows it, and refuses otherwise.
  if (major === 9) return majorSpec;

  if (lacksFixes(astroVersion)) return undefined;

  let releases: { version: string; astroRange: string }[];
  try {
    const stdout = spawn.output(
      'npm',
      // npm's default retries take over a minute when the registry is unreachable.
      ['view', '@astrojs/node@>=7', 'version', 'peerDependencies.astro', '--json', '--fetch-retries=1'],
      { cwd: projectDir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 },
    );
    // A single match is printed as an object rather than an array.
    const found = [JSON.parse(stdout)].flat() as { version: string; 'peerDependencies.astro'?: string }[];
    releases = found.flatMap(({ version, 'peerDependencies.astro': astroRange }) =>
      astroRange ? [{ version, astroRange }] : [],
    );
    if (releases.length === 0) throw new Error('the registry returned no peer dependency ranges');
  } catch (error) {
    // Where the newest release of the major doesn't run on every Astro of its major.
    const fallback =
      major === 11 ? '@astrojs/node@11.1.15'
      : major === 10 && semver.lt(astroVersion, '6.3.0') ? '@astrojs/node@10.0.6'
      : major === 10 && semver.lt(astroVersion, '6.4.0') ? '@astrojs/node@10.1.1'
      : majorSpec;
    process.stderr.write(
      `⚠️  Could not look up which @astrojs/node releases accept Astro ${astroVersion} ` +
        `(${(error as Error).message}); using ${fallback}.\n`,
    );
    return fallback;
  }
  const versions = releases.map(({ version }) => version);
  const newest = semver.maxSatisfying(
    releases
      .filter(
        ({ version, astroRange }) =>
          acceptsAstro(astroRange, astroVersion) &&
          !(semver.lt(astroVersion, '6.4.0') && semver.satisfies(version, ASTROJS_NODE_NEEDS_ASTRO_6_4)),
      )
      .map(({ version }) => version),
    '*',
  );
  if (!newest) return undefined;
  const majorRange = `^${semver.major(newest)}`;
  // A caret range would resolve to a newer release that can't be used with this Astro.
  const pinned = semver.maxSatisfying(versions, majorRange) !== newest;
  return `@astrojs/node@${pinned ? newest : majorRange}`;
};

/**
 * What to tell a user whose installed `@astrojs/node` is made for another
 * Astro major and doesn't accept the installed Astro. A release of the right
 * major is left alone: it often runs on an Astro older than its peer range.
 * Not an error by itself: some pairs of different majors build and run too.
 */
const astroNodeMismatch = (projectDir: string, astroVersion: string): string | undefined => {
  const node = getProjectPackageInfo('@astrojs/node', projectDir);
  const astroRange = node?.packageJson.peerDependencies?.astro;
  if (!node?.version || !astroRange || acceptsAstro(astroRange, astroVersion)) return undefined;
  if (semver.major(node.version) === ASTROJS_NODE_MAJOR[semver.major(astroVersion)]) return undefined;
  const spec = lacksFixes(astroVersion) ? undefined : astroNodeSpec(projectDir, astroVersion);
  const fix = spec
    ? `Run \`${installCommandText(detectPackageManagerInstallCommand(projectDir, spec))}\`.`
    : `${noAstroNodeReason(astroVersion)}. Run \`${astroUpdateCommand(projectDir, astroVersion)}\`.`;
  return (
    `The installed @astrojs/node ${node.version} accepts Astro ${astroRange}, but Astro ${astroVersion} is ` +
    `installed. The build can fail, or the server can fail at start. ${fix}`
  );
};

/**
 * Fails on the pairs whose build passes and whose server crashes before it
 * listens, although the peer ranges accept most of them: `@astrojs/node` calls
 * `app.getLogger` from 11.1.3 on, which Astro 7 has from 7.2.3, and
 * `app.getAdapterLogger` in 10.0.x, which Astro 6 has only before 6.3.0.
 */
const assertAstroNodeStarts = (projectDir: string, astroVersion: string): void => {
  const node = getProjectPackageInfo('@astrojs/node', projectDir)?.version;
  if (!node) return;
  let needs: string;
  let command: string;
  if (semver.major(astroVersion) === 7 && lacksFixes(astroVersion) && semver.gte(node, '11.1.3')) {
    needs = 'Astro 7.2.3 or later';
    command = astroUpdateCommand(projectDir, astroVersion);
  } else if (semver.satisfies(astroVersion, '>=6.3.0 <7') && semver.satisfies(node, '~10.0.0')) {
    needs = 'an Astro 6 before 6.3.0';
    // A minimum, because a package manager can keep an installed 10.0.x for `^10`.
    const spec = `@astrojs/node@${semver.lt(astroVersion, '6.4.0') ? '10.1.1' : '^10.1.4'}`;
    command = installCommandText(detectPackageManagerInstallCommand(projectDir, spec));
  } else {
    return;
  }
  throw new HostingError('AstroNodeVersionError', {
    message: `The server can't start: @astrojs/node ${node} needs ${needs}, but Astro ${astroVersion} is installed.`,
    resolution: `Run \`${command}\` and re-run.`,
  });
};

/** Warns when the release that was just installed is not the newest one, or an advisory covers it. */
const warnAboutInstalledAstroNode = (projectDir: string, astroVersion: string, spec: string): void => {
  const node = getProjectPackageInfo('@astrojs/node', projectDir)?.version;
  if (!node) return;
  if (semver.satisfies(node, ASTROJS_NODE_WITH_ADVISORY)) {
    const command = installCommandText(
      detectPackageManagerInstallCommand(projectDir, 'astro@latest @astrojs/node@latest'),
    );
    process.stderr.write(
      `⚠️  Published security advisories cover @astrojs/node ${node}, and no release for Astro ` +
        `${semver.major(astroVersion)} fixes them all. To get one that does, follow Astro's upgrade guide and run \`${command}\`.\n`,
    );
  } else if (/@\d/.test(spec)) {
    process.stderr.write(
      `⚠️  @astrojs/node ${node} is not the newest release, which needs a newer Astro than ${astroVersion}. ` +
        `To get it, run \`${astroUpdateCommand(projectDir, astroVersion)}\`.\n`,
    );
  }
};

const installAstroJsNode = (projectDir: string, astroVersion: string): void => {
  // Re-check presence right before install: when a user runs the same
  // adapter twice in a single Node process (rare but observed in test
  // harnesses), the first call already installed the dep — skip the
  // second to keep the operation idempotent.
  if (userHasAstroJsNode(projectDir)) {
    return;
  }
  // Save into the user's package.json (instead of the prior `--no-save`)
  // so the dependency is pinned. Without that pin, an incremental
  // redeploy that runs `pnpm install` / `yarn install` / `npm ci` on a
  // fresh checkout (CI/CD, container builds) reinstates node_modules
  // without @astrojs/node, and the next `astro build` fails with
  // `[NoAdapterInstalled]`.
  //
  // Detect the user's package manager from their lockfile so we don't
  // corrupt it (pnpm/yarn lockfiles can't be touched by `npm install`).
  // The user will see a NEW entry in their package.json + their
  // lockfile after this install — they should commit both for
  // reproducibility.
  const spec = astroNodeSpec(projectDir, astroVersion);
  if (!spec) {
    throw new HostingError('AstroBridgeInstallError', {
      message: `${noAstroNodeReason(astroVersion)}, so Hosting did not install one for the Astro SSR bridge.`,
      resolution: `Run \`${astroUpdateCommand(projectDir, astroVersion)}\` and re-run.`,
    });
  }
  const install = detectPackageManagerInstallCommand(projectDir, spec);
  process.stderr.write(
    `\u{1F4E6} Installing ${spec} via ${install.command} ` +
      `(saved to package.json — commit the change so CI rebuilds reproduce)\n`,
  );
  try {
    spawn.sync(install.command, install.args, {
      cwd: projectDir,
      stdio: 'inherit',
    });
  } catch (error) {
    throw new HostingError(
      'AstroBridgeInstallError',
      {
        message:
          'Failed to install @astrojs/node — required for the Astro SSR bridge.',
        resolution:
          `Run \`${installCommandText(install)}\` in your project to see why, then re-run. ` +
          'If it reports a peer dependency conflict, ' +
          (lacksFixes(astroVersion)
            ? `update Astro with \`${astroUpdateCommand(projectDir, astroVersion)}\`. ` +
              `${noAstroNodeReason(astroVersion)}, so Hosting does not install one of those.`
            : `install a release that accepts Astro ${astroVersion}: ` +
              '`npm view "@astrojs/node@>=7" version peerDependencies.astro` lists them.'),
      },
      error as Error,
    );
  }
  warnAboutInstalledAstroNode(projectDir, astroVersion, spec);
};

/**
 * Source of the statement that writes the bridge sentinel. Both bridges
 * run it from the `config` hook of a Vite plugin with `apply: 'build'`, so
 * the file exists only when a Vite build loaded the bridge config.
 */
const writeSentinelSource = (sentinelPath: string): string =>
  `writeFileSync(${JSON.stringify(sentinelPath)}, '')`;

const buildBridgeConfigSource = (
  userConfigRelativePath: string,
  bodySizeLimit: number,
  sentinelPath: string,
): string => `import { writeFileSync } from 'node:fs';
import userConfig from '${userConfigRelativePath}';
import node from '@astrojs/node';

if (userConfig.adapter) {
  process.stderr.write(
    \`[hosting:astro] replacing user adapter "\${userConfig.adapter.name}" with @astrojs/node (standalone).\\n\`,
  );
}

export default {
  ...userConfig,
  output: 'server',
  adapter: node({ mode: 'standalone', bodySizeLimit: ${bodySizeLimit} }),
  vite: {
    ...(userConfig.vite ?? {}),
    ssr: {
      ...((userConfig.vite ?? {}).ssr ?? {}),
      // Bundle every transitive dep into the server output so the
      // Lambda zip needs no node_modules at runtime. Known caveat:
      // some CJS-only packages (e.g. \`cssesc\` reached through
      // \`astro:content\` build-time sync) fail Vite's SSR module
      // runner with "module is not defined". Workarounds: avoid
      // content collections, or pin the affected package via
      // \`vite.ssr.noExternal: ['my-pkg']\` in your astro.config.
      noExternal: true,
    },
    plugins: [
      ...((userConfig.vite ?? {}).plugins ?? []),
      {
        name: 'aws-blocks-hosting:config-bridge-applied',
        apply: 'build',
        config: () => {
          ${writeSentinelSource(sentinelPath)};
        },
      },
    ],
  },
};
`;

/**
 * Bridge for an app that wired `@astrojs/node` itself: the app's config is
 * passed through unchanged, plus one Vite plugin that sets
 * `ssr.noExternal: true`, so the server output imports nothing from the
 * app's `node_modules` (which the Lambda zip does not contain).
 *
 * The setting comes from a plugin with `apply: 'build'` rather than from
 * `vite.ssr` so that it reaches the Vite build only. `astro build` also
 * starts a Vite dev server to sync content collections, and there
 * `noExternal: true` runs CJS-only packages through the module runner,
 * which fails with "module is not defined".
 *
 * A package the app lists in `vite.ssr.external` stays external: Vite gives
 * an explicit `external` list priority over `noExternal: true`.
 *
 * The plugin also writes the bridge sentinel, and records the `mode` that
 * `@astrojs/node` 10 or later serializes into its options module
 * (`export const mode = "standalone";`), so the adapter can reject
 * `middleware` mode after the build.
 */
const buildBundlingBridgeConfigSource = (
  userConfigRelativePath: string,
  sentinelPath: string,
  nodeModePath: string,
): string => `import { writeFileSync } from 'node:fs';
import userConfig from '${userConfigRelativePath}';

export default {
  ...userConfig,
  vite: {
    ...(userConfig.vite ?? {}),
    plugins: [
      ...((userConfig.vite ?? {}).plugins ?? []),
      {
        name: 'aws-blocks-hosting:bundle-server-dependencies',
        apply: 'build',
        config: () => {
          ${writeSentinelSource(sentinelPath)};
          return { ssr: { noExternal: true } };
        },
        transform: {
          filter: { id: /^\\0virtual:astro-node:config$/ },
          handler: (code, id) => {
            if (id !== ${JSON.stringify(ASTRO_NODE_CONFIG_MODULE_ID)}) return;
            const mode = /^export\\s+const\\s+mode\\s*=\\s*"([^"]*)"/m.exec(code);
            if (mode) writeFileSync(${JSON.stringify(nodeModePath)}, mode[1]);
          },
        },
      },
    ],
  },
};
`;

/**
 * Run the Astro build, through the bridge config when `bridge` is set.
 * @returns the command that ran
 */
const runAstroBuild = (
  projectDir: string,
  astroVersion: string,
  buildCommand: string[] | undefined,
  bridge: AstroBridgeMode['adapter'] | undefined,
): string[] => {
  const userCommand = buildCommand && buildCommand.length > 0 ? buildCommand : undefined;
  const viaBuildScript = !userCommand && projectHasBuildScript(projectDir);
  const baseCmd = userCommand ?? (viaBuildScript ? ['npm', 'run', 'build'] : ['npx', 'astro', 'build']);
  // `npm run build -- <args>` hands the args to the script, and so does a
  // user command that wraps one. The fallback runs `astro build` directly,
  // and Astro ignores options after `--`, so it takes `--config` as is.
  const separator = userCommand || viaBuildScript ? ['--'] : [];
  const cmd = bridge
    ? [
        ...baseCmd,
        ...separator,
        '--config',
        path.posix.join(BRIDGE_DIR_REL, BRIDGE_CONFIG_FILE),
      ]
    : baseCmd;

  const nodeMismatch = bridge && astroNodeMismatch(projectDir, astroVersion);
  if (nodeMismatch) process.stderr.write(`⚠️  ${nodeMismatch}\n`);

  process.stderr.write(`\u{1F528} Running Astro build: ${cmd.join(' ')}\n`);
  try {
    const [bin, ...args] = cmd;
    spawn.sync(bin!, args, {
      cwd: projectDir,
      stdio: 'inherit',
      env: appBuildEnv(),
    });
  } catch (error) {
    // The app's own `@astrojs/node` is built with its dependencies bundled,
    // which the app's own `astro build` doesn't do: a package that can't be
    // bundled fails only this build, often while prerendering.
    const bundlingCause =
      bridge === 'user'
        ? 'This build bundles the server dependencies into dist/server, because the server ' +
          'function is deployed without node_modules. A package that can\'t be bundled (for ' +
          'example, one that reads files next to its own code through __dirname) fails this ' +
          'build. If only prerendered pages use that package, list it in `vite.ssr.external` ' +
          'in your astro.config: prerendering runs where node_modules is installed. Don\'t list ' +
          'a package that on-demand pages use: it isn\'t deployed, and the server fails at start.\n'
        : '';
    throw new HostingError(
      'AstroBuildError',
      {
        message: 'Astro build failed.',
        resolution:
          'Check the build output above. ' +
          (nodeMismatch ? `${nodeMismatch}\n` : '') +
          bundlingCause +
          'Common causes:\n' +
          '  - Missing dependencies (run: npm install)\n' +
          '  - Invalid astro.config.{ts,mjs}\n' +
          '  - TypeScript errors in your pages or components',
      },
      error as Error,
    );
  }
  return cmd;
};

/**
 * The build exited 0 without loading the bridge config passed with `--config`.
 * `fromOption` is whether the command came from the adapter's `buildCommand`
 * option rather than from the app's `build` script.
 */
const bridgeNotAppliedError = (cmd: string[], fromOption: boolean): HostingError =>
  new HostingError('AstroBuildConfigNotAppliedError', {
    message:
      `The Astro build (\`${cmd.join(' ')}\`) did not use the config passed with \`--config\`, ` +
      'so its server output would import packages from node_modules, which is not deployed.',
    resolution: fromOption
      ? 'The `buildCommand` option did not pass `--config` through to `astro build`. Hosting ' +
        'appends `-- --config <file>` to it, so the command must hand the arguments after `--` ' +
        'on to `astro build` (as `npm run build` does when the script ends with `astro build`; ' +
        '`npx astro build` does not). Change `buildCommand`, or remove it to let Hosting run ' +
        'the `build` script, or `npx astro build --config <file>` when there is none.'
      : 'The build command did not pass `--config` through to `astro build`. ' +
        '`npm run build -- --config <file>` passes it only when the `build` script in package.json ' +
        'ends with `astro build`. Make your `build` script end with `astro build`, or remove it ' +
        'to let Hosting run `npx astro build --config <file>`.',
  });

/**
 * `mode` that `@astrojs/node` 9 or earlier wrote into the server entry:
 * Astro inlines the adapter's options there as `const _args = {...}`
 * (`JSON.stringify(args, null, 4)` on Astro 5). Later versions pass them
 * through a virtual module instead, which the bundling bridge records.
 */
const readAstroNodeEntryMode = (serverEntry: string): string | undefined => {
  const source = fs.readFileSync(serverEntry, 'utf-8');
  return /\b_args\s*=\s*\{[^}]*"mode"\s*:\s*"([^"]*)"/.exec(source)?.[1];
};

const nodeMiddlewareModeError = (): HostingError =>
  new HostingError('AstroNodeMiddlewareModeError', {
    message:
      "astro.config sets `adapter: node({ mode: 'middleware' })`. In that mode, " +
      'dist/server/entry.mjs exports a request handler and starts no server, ' +
      'so the server function would answer no request.',
    resolution:
      "Set `adapter: node({ mode: 'standalone' })` in your astro.config, or remove the " +
      '`adapter` field to let Hosting set up @astrojs/node.',
  });

const projectHasBuildScript = (projectDir: string): boolean => {
  const pkgPath = path.join(projectDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    return Boolean(pkg.scripts?.build);
  } catch {
    return false;
  }
};

const ASTRO_CONFIG_FILES = [
  'astro.config.ts',
  'astro.config.mts',
  'astro.config.mjs',
  'astro.config.js',
  'astro.config.cjs',
];

const findAstroConfigPath = (projectDir: string): string | undefined =>
  ASTRO_CONFIG_FILES.map((f) => path.join(projectDir, f)).find((p) =>
    fs.existsSync(p),
  );

const loadAstroConfig = (projectDir: string): AstroConfigShape => {
  const configPath = findAstroConfigPath(projectDir);
  if (!configPath) return {};
  try {
    // `tryNative`: import the config natively first. Astro 7's `astro/config`
    // pulls in a Vite build that uses `import.meta.require`, which jiti's
    // CJS transform rejects, silently dropping the whole config (redirects,
    // trailingSlash, image settings).
    const jiti = createJiti(projectDir, {
      interopDefault: true,
      tryNative: true,
    });
    const mod = jiti(configPath) as
      | AstroConfigShape
      | { default?: AstroConfigShape };
    const config: AstroConfigShape =
      mod && typeof mod === 'object' && 'default' in mod && mod.default
        ? (mod.default as AstroConfigShape)
        : (mod as AstroConfigShape);
    return config ?? {};
  } catch (error) {
    process.stderr.write(
      `⚠️  Failed to load astro.config (${path.basename(configPath)}); ` +
        `falling back to defaults. Error: ${(error as Error).message}\n`,
    );
    return {};
  }
};

/**
 * Translate Astro's `redirects:` config table into the manifest's
 * `redirects[]` shape. Astro accepts two value forms:
 *   - string shorthand:    `'/old': '/new'`             → 301
 *   - object with status:  `'/old': { destination, status }`
 * `status` defaults to 301 when omitted. Unknown / malformed entries are
 * skipped silently — Astro treats malformed redirect entries the same way
 * (they fall through to its router) and we don't want a typo in
 * `astro.config` to fail the whole build.
 *
 * Dynamic sources (Astro route params, `[param]` / `[...rest]`) go through
 * {@link translateAstroRedirect}: a trailing rest param becomes the doors'
 * `/*` suffix wildcard (plus a bare-prefix companion, since a rest param also
 * matches the empty tail), and any other dynamic source is NOT lifted, so
 * Astro's own router answers it (the server in SSR output, its generated
 * redirect pages in static output). Every door then sees only patterns it
 * can express: exact paths and a trailing `/*`.
 *
 * Every lifted redirect drops the query: Astro sends a configured destination
 * without the request's query string.
 *
 * Order: Astro matches a static route before a dynamic one, and the doors
 * match first-to-last, so exact sources come first, then wildcard sources by
 * longest prefix, each group in declared order.
 *
 * @internal Exported for tests.
 */
export const liftAstroRedirects = (
  config: Record<string, unknown>,
  projectDir?: string,
): Redirect[] => {
  const redirects = config.redirects;
  if (!redirects || typeof redirects !== 'object') return [];
  const exact: Redirect[] = [];
  const wildcard: Redirect[] = [];
  const keptInAstro: string[] = [];
  for (const [source, value] of Object.entries(
    redirects as Record<string, unknown>,
  )) {
    let destination: string;
    let statusCode: 301 | 302 | 307 | 308 = 301;
    if (typeof value === 'string') {
      destination = value;
    } else if (
      value &&
      typeof value === 'object' &&
      'destination' in value &&
      typeof (value as { destination?: unknown }).destination === 'string'
    ) {
      const v = value as { destination: string; status?: unknown };
      const rawStatus = typeof v.status === 'number' ? v.status : 301;
      statusCode =
        rawStatus === 302 || rawStatus === 307 || rawStatus === 308
          ? rawStatus
          : 301;
      destination = v.destination;
    } else {
      continue;
    }
    let translated = translateAstroRedirect(source, destination);
    // Astro matches the app's own pages and public files before a rest-param
    // redirect; the doors match redirects first. So a wildcard whose prefix
    // also holds pages or files stays with Astro, which keeps that order.
    const wild = translated?.find((r) => r.source.endsWith('/*'));
    if (wild && appHasRoutesUnder(config, projectDir, wild.source.slice(0, -2))) {
      translated = null;
    }
    if (translated === null) {
      keptInAstro.push(source);
      continue;
    }
    for (const r of translated) {
      (r.source.endsWith('/*') ? wildcard : exact).push({ ...r, statusCode, dropQuery: true });
    }
  }
  if (keptInAstro.length > 0) {
    process.stderr.write(
      `ℹ️  Astro redirect(s) left to Astro's router (a route param the front door can't match): ` +
        `${keptInAstro.join(', ')}. Only a trailing rest param over a path with no pages of its own (\`/old/[...path]\` → \`/new/[...path]\`) ` +
        `is applied at the front door.\n`,
    );
  }
  // Stable sort: longest wildcard prefix first, declared order otherwise.
  const byPrefix = wildcard
    .map((r, i) => ({ r, i }))
    .sort((a, b) => b.r.source.length - a.r.source.length || a.i - b.i)
    .map(({ r }) => r);
  const seen = new Set<string>();
  return [...exact, ...byPrefix].filter((r) => {
    if (seen.has(r.source)) return false; // first declaration wins, as in Astro
    seen.add(r.source);
    return true;
  });
};

/**
 * Whether the Astro app may have pages or public files at or under `prefix`
 * (`/blog` → `src/pages/blog.*`, `src/pages/blog/`, `public/blog`), reading
 * `srcDir` / `publicDir` from the config. A dynamic page on the way there
 * (`src/pages/[section]/…`) counts too, since it may match the prefix. Unknown
 * (`projectDir` not given) is `false`. Routes added by integrations
 * (`injectRoute`) aren't seen.
 */
const appHasRoutesUnder = (
  config: Record<string, unknown>,
  projectDir: string | undefined,
  prefix: string,
): boolean => {
  if (!projectDir) return false;
  const segments = prefix.split('/').filter(Boolean);
  const srcDir = typeof config.srcDir === 'string' ? config.srcDir : './src';
  const publicDir = typeof config.publicDir === 'string' ? config.publicDir : './public';
  if (fs.existsSync(path.resolve(projectDir, publicDir, ...segments))) return true;
  let dir = path.resolve(projectDir, srcDir, 'pages');
  for (const [i, segment] of segments.entries()) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    const last = i === segments.length - 1;
    const entries = fs.readdirSync(dir);
    if (entries.some((f) => f.startsWith('[') || (last && path.parse(f).name === segment))) return true;
    dir = path.join(dir, segment);
  }
  return false;
};

/** Matches one Astro route param segment: `[name]` or `[...name]`. */
const ASTRO_PARAM_SEGMENT = /^\[(\.\.\.)?([A-Za-z_$][\w$]*)\]$/;

/**
 * Translate one Astro redirect into the door redirect form, or `null` when the
 * front door can't express it and Astro's router must answer it.
 *
 * - No params: lifted as written.
 * - A source whose only param is a trailing rest param (`/blog/[...slug]`):
 *   lifted as `/blog/*` plus the bare `/blog` (a rest param matches the empty
 *   tail too). The destination may end in the same rest param
 *   (`/posts/[...slug]` → `/posts/*`, the tail spliced in; the bare companion
 *   goes to `/posts`) or have no params at all (every match goes to it).
 * - Anything else stays with Astro: a single `[param]` (the doors' trailing
 *   `*` matches more than one segment, so it would also catch `/blog/a/b`,
 *   which Astro doesn't), a param before the last segment or inside a segment
 *   (`/[lang]/old`, `/blog/[id].html`), more than one param, a destination
 *   that uses a param other than the source's trailing rest param, and an
 *   absolute destination with params (Astro doesn't substitute those).
 *
 * @internal Exported for tests.
 */
export const translateAstroRedirect = (
  source: string,
  destination: string,
): Array<{ source: string; destination: string }> | null => {
  const hasParam = (p: string): boolean => /\[[^\]]*\]/.test(p);
  if (!hasParam(source)) {
    // A destination param with no source param has nothing to fill it.
    return hasParam(destination) ? null : [{ source, destination }];
  }
  const srcSegments = source.split('/');
  const last = srcSegments[srcSegments.length - 1];
  const lastParam = ASTRO_PARAM_SEGMENT.exec(last);
  if (lastParam?.[1] !== '...') return null;
  const prefix = srcSegments.slice(0, -1).join('/');
  // A root rest param (`/[...all]`) has an empty prefix and stays with Astro:
  // its `/*` would shadow every page and asset of the app.
  if (!prefix.startsWith('/') || hasParam(prefix)) return null;
  const name = lastParam[2];

  let wildDest: string;
  let bareDest: string;
  if (!hasParam(destination)) {
    wildDest = destination;
    bareDest = destination;
  } else {
    if (!destination.startsWith('/')) return null;
    const dstSegments = destination.split('/');
    const dstLast = dstSegments[dstSegments.length - 1];
    const dstPrefix = dstSegments.slice(0, -1).join('/');
    if (dstLast !== `[...${name}]` || hasParam(dstPrefix)) return null;
    wildDest = `${dstPrefix}/*`;
    bareDest = dstPrefix === '' ? '/' : dstPrefix;
  }
  return [
    { source: `${prefix}/*`, destination: wildDest },
    { source: prefix, destination: bareDest },
  ];
};

const directoryHasFiles = (dir: string): boolean => {
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).length > 0;
};

/**
 * Validate a server/hybrid build output.
 *
 * `dist/server/entry.mjs` is the required artifact — its absence means the
 * @astrojs/node standalone build didn't run (throws). An EMPTY `dist/client`,
 * however, is valid: a pure-SSR app with no static assets (no `public/` files,
 * no prerendered pages) produces one, and CloudFront simply routes every
 * request to the SSR Lambda. So do NOT treat an empty client dir as missing —
 * just ensure it exists (Astro normally creates it) so downstream asset
 * handling (`staticAssets.directory`, prerender globbing) has a valid path.
 *
 * Exported for unit testing.
 */
export const ensureSsrBuildOutput = (
  clientDir: string,
  serverDir: string,
  serverEntry: string,
  output: AstroOutput,
): void => {
  if (!fs.existsSync(serverEntry)) {
    throw buildOutputMissingError(serverDir, output);
  }
  // `dist/client` only holds static assets (public/, prerendered pages, hashed
  // client JS/CSS); a pure-SSR build legitimately emits none. `mkdirSync` with
  // `recursive` is idempotent, so create unconditionally — but emit a breadcrumb
  // only when we actually materialize an ABSENT dir, so a silently-empty client
  // (a broken build that dropped its assets) still surfaces in build logs rather
  // than being masked by the create.
  const clientAbsent = !fs.existsSync(clientDir);
  fs.mkdirSync(clientDir, { recursive: true });
  if (clientAbsent) {
    process.stderr.write(
      'ℹ️  No dist/client emitted; treating as a pure-SSR build (CloudFront routes all requests to the SSR Lambda).\n',
    );
  }
};

const buildOutputMissingError = (
  missingPath: string,
  mode: AstroOutput,
): HostingError =>
  new HostingError('AstroBuildOutputMissingError', {
    message: `Astro ${mode} build output is missing or empty at ${missingPath}.`,
    resolution:
      mode === 'static'
        ? 'Run `astro build` and confirm `dist/` is populated.'
        : 'Run `astro build` with `output: "server"` (or `"hybrid"`) and the @astrojs/node adapter ' +
          'in standalone mode so `dist/server/entry.mjs` is emitted.',
  });

// ---- manifest builders ----

const buildStaticManifest = (distDir: string): DeployManifest => {
  const errorPages = detectErrorPages(distDir);
  return {
    version: 1,
    compute: {},
    staticAssets: {
      directory: distDir,
      // Astro content-hashes assets into `_astro/`; the rest of dist/ is
      // user HTML and assets from `public/` which must NOT be immutable.
      immutablePaths: ['_astro/*'],
      // Astro static output is ALWAYS multi-page: each route is prerendered
      // to its own `<path>/index.html`. Declare it explicitly so the L3
      // uses directory-index resolution (e.g. /about → about/index.html)
      // rather than SPA fallback (every path → /index.html). Without this,
      // a static Astro site with no 404.astro was misclassified as a SPA
      // and every route rendered the home page.
      spaFallback: false,
    },
    routes: [{ pattern: '/*', target: 'static' }],
    ...(Object.keys(errorPages).length > 0 ? { errorPages } : {}),
  };
};

/**
 * Decide whether the SSR Lambda must ship the native `sharp` binary.
 *
 * Astro's DEFAULT image service is `sharp` (config `image.service` unset).
 * The app opts OUT by pointing `image.service.entrypoint` at a non-sharp
 * service — `astro/assets/services/noop` (passthrough) or a custom service.
 * We ship sharp UNLESS the app explicitly chose such a service, so a default
 * Astro SSR app gets working `/_image` optimization automatically, while an
 * app that deliberately picked noop/custom is respected (and not bloated with
 * ~19 MB of libvips it won't call).
 * @internal
 */
export const astroUsesSharpService = (config: AstroConfigShape): boolean => {
  const entry = config.image?.service?.entrypoint;
  // Unset → Astro default → sharp. Explicit sharp entrypoint → sharp.
  if (entry === undefined || entry === null) return true;
  if (typeof entry !== 'string') return true;
  // Matches the built-in `astro/assets/services/sharp` and any custom entry
  // ending in `/sharp` (or bare `sharp`).
  return /(^|\/)sharp$/.test(entry);
};

/**
 * Install a **linux-x64 glibc** `sharp` into the Astro SSR server bundle's
 * `node_modules/` so the runtime `await import('sharp')` in Astro's sharp
 * image service resolves against the Lambda's platform (Node 20, linux-x64).
 *
 * Why post-build + into the server dir: the Astro Vite build (`noExternal`)
 * can't bundle a native `.node` module, so sharp stays an external runtime
 * import. `entry.mjs` lives in `dist/server/`, so Node resolves `import('sharp')`
 * from `dist/server/node_modules/sharp` — that's the install target. The whole
 * `dist/` tree (server/ + client/) is what the L3 zips for the Lambda, so a
 * binary installed here ships with the function.
 *
 * Forces `--os=linux --cpu=x64 --libc=glibc --include=optional` (a plain
 * `npm install` on a macOS build host fetches darwin-arm64 and crashes the
 * Lambda with MissingSharp — the exact trap that pushed this app onto `noop`),
 * then prunes the `@img/sharp-wasm32` fallback (~8.7 MB, never used on
 * linux-x64) and other dead weight. Net add ≈ 19.5 MB unzipped — ~8% of
 * Lambda's 250 MB unzipped limit. Mirrors the Nitro adapter's IPX bundle.
 *
 * `arch` defaults to the adapter run's target ({@link targetComputeArch}):
 * `x64` for Lambda, `arm64` for Lambda Web Functions (`compute.type:
 * 'web-function'`), which installs `@img/sharp-linux-arm64` instead.
 *
 * Idempotent only for a sharp already within {@link SHARP_VERSION_RANGE}: a
 * bundled sharp below that floor is vulnerable (GHSA-wq5f-xc86-pv6w) and is
 * reinstalled.
 * @internal
 */
export const installSharpForAstroSsr = (
  serverDir: string,
  arch: ComputeArch = targetComputeArch(),
): void => {
  // Idempotent: skip if a patched linux-<arch> sharp is already present.
  if (hasPatchedLinuxSharp(serverDir, arch)) return;

  fs.mkdirSync(serverDir, { recursive: true });
  // A minimal package.json so `npm install <pkg>` writes into THIS dir's
  // node_modules and doesn't walk up to the project root.
  const pkgJsonPath = path.join(serverDir, 'package.json');
  const hadPkgJson = fs.existsSync(pkgJsonPath);
  if (!hadPkgJson) {
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify(
        { name: 'astro-ssr-server-bundle', private: true, type: 'module' },
        null,
        2,
      ),
      'utf-8',
    );
  }

  process.stderr.write(
    `\u{1F4F8} Installing sharp (linux-${arch}) into the Astro SSR bundle for /_image optimization\n`,
  );
  try {
    // `spawn.sync` here is the local ./spawn.js wrapper, which THROWS on a
    // non-zero exit (spawn.ts: `if (result.status !== 0) throw`) as well as on
    // a spawn error (ENOENT/EACCES). So a failed `npm install` (network,
    // registry timeout, resolution conflict) does NOT return silently — it
    // lands in the catch below and fails the build loudly.
    spawn.sync(
      'npm',
      [
        'install',
        `sharp@${ASTRO_SHARP_VERSION}`,
        '--no-audit',
        '--no-fund',
        '--silent',
        '--include=optional',
        '--omit=dev',
        '--os=linux',
        `--cpu=${arch}`,
        '--libc=glibc',
      ],
      { cwd: serverDir, stdio: 'inherit' },
    );
  } catch (error) {
    // Best-effort: if we created the package.json for this install and the
    // install failed, remove it so a subsequent build isn't fooled by a stale
    // `hadPkgJson === true` on retry.
    if (!hadPkgJson) {
      try {
        fs.unlinkSync(pkgJsonPath);
      } catch {
        // best-effort
      }
    }
    throw new HostingError(
      'AstroSharpInstallError',
      {
        message:
          `Failed to install a linux-${arch} \`sharp\` into the Astro SSR bundle for \`/_image\` optimization.`,
        resolution:
          'Ensure `npm` is on PATH and the build host can reach the npm registry. ' +
          'To ship without native image optimization, set `image.service` to ' +
          '`astro/assets/services/noop` in astro.config (the SSR endpoint then ' +
          'passes images through without resizing).',
      },
      error as Error,
    );
  }

  // Drop the wasm fallback (never used on linux-x64) — it's ~8.7 MB of dead
  // weight in the Lambda zip.
  const wasm = path.join(serverDir, 'node_modules', '@img', 'sharp-wasm32');
  try {
    fs.rmSync(wasm, { recursive: true, force: true });
  } catch {
    // best-effort
  }
};

/**
 * Marker injected into a patched Astro assets chunk (idempotency + tests).
 * @internal
 */
export const ASTRO_REDIRECT_PATCH_MARKER = '__blocksFetchAllowedRedirects';

/**
 * Injected helper source. Follows up to `MAX` redirects, re-validating EACH
 * hop's URL against Astro's own `isRemoteAllowed(url, allowlistConfig)` before
 * requesting it — so a redirect can never escape the `image.domains` /
 * `remotePatterns` allowlist (SSRF-safe). On a disallowed hop it returns the
 * 3xx response unchanged, letting Astro's existing 3xx-throw reject it. Uses
 * `redirect: "manual"` per hop so we see each Location.
 * @internal
 */
const ASTRO_REDIRECT_HELPER = `async function ${ASTRO_REDIRECT_PATCH_MARKER}(startUrl, allowlistConfig, isAllowed) {
  let current = startUrl;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(current, { redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get("location");
    if (!loc) return res;
    const next = new URL(loc, current).toString();
    // Re-check the redirect TARGET against the allowlist — never follow past it.
    if (allowlistConfig && isAllowed && !isAllowed(next, allowlistConfig)) return res;
    current = next;
  }
  return await fetch(current, { redirect: "manual" });
}
`;

/**
 * Patch Astro's built server bundle so the remote-image endpoint FOLLOWS
 * redirects (re-validated per hop — see {@link ASTRO_REDIRECT_HELPER}) instead
 * of throwing on the first 3xx.
 *
 * Astro core does `const response = await fetch(url, { redirect: "manual" })`
 * then throws on `status >= 300 && < 400`. An allowlisted host that 302s to
 * its CDN (picsum.photos → fastly) therefore 500s `/_image`. We replace ONLY
 * the `fetch(url, { redirect: "manual" })` call sites with the injected helper,
 * which resolves allowed redirects to a 2xx (so the existing 3xx-throw no
 * longer fires) while a disallowed redirect still returns a 3xx that Astro
 * rejects. Best-effort + idempotent: silent no-op if the shape isn't found (a
 * future Astro refactor) or the patch already ran.
 * @internal
 */
export const patchAstroRemoteImageRedirects = (serverDir: string): void => {
  if (!fs.existsSync(serverDir)) return;
  const chunks = fg.sync('**/*.mjs', {
    cwd: serverDir,
    absolute: true,
    ignore: ['**/node_modules/**'],
  });
  // Match `fetch(<urlVar>, { redirect: "manual" })` where <urlVar> is a bare
  // identifier (Astro passes the source URL variable). Whitespace-tolerant.
  const callRe =
    /await\s+fetch\(\s*([A-Za-z_$][\w$]*)\s*,\s*\{\s*redirect:\s*["']manual["']\s*\}\s*\)/g;

  let filesPatched = 0;
  for (const chunk of chunks) {
    let src: string;
    try {
      src = fs.readFileSync(chunk, 'utf-8');
    } catch {
      continue;
    }
    // Only touch the chunk that actually fetches remote images (has the
    // allowlist symbol + the manual-redirect fetch).
    if (!/isRemoteAllowed/.test(src)) continue;
    if (src.includes(ASTRO_REDIRECT_PATCH_MARKER)) continue; // idempotent
    if (!callRe.test(src)) continue;
    callRe.lastIndex = 0;
    // Replace each `fetch(u,{redirect:"manual"})` with the helper, threading
    // the local `allowlistConfig` + imported `isRemoteAllowed`.
    let next = src.replace(
      callRe,
      `await ${ASTRO_REDIRECT_PATCH_MARKER}($1, typeof allowlistConfig !== "undefined" ? allowlistConfig : void 0, isRemoteAllowed)`,
    );
    // Prepend the helper once at the top of the chunk. It lands BEFORE the
    // chunk's import statements, which is fine: ESM `import`s hoist regardless
    // of textual position, and the helper has no import dependency of its own.
    next = `${ASTRO_REDIRECT_HELPER}\n${next}`;
    fs.writeFileSync(chunk, next, 'utf-8');
    filesPatched++;
  }

  if (filesPatched === 0) {
    process.stderr.write(
      '⚠️  Astro remote-image redirect patch found no matching fetch(…{redirect:"manual"}); ' +
        'a redirecting allowlisted remote source may 500 on /_image ' +
        '(see patchAstroRemoteImageRedirects).\n',
    );
    return;
  }
  process.stderr.write(
    `\u{1F527} Patched Astro remote-image fetch to follow allowlisted redirects ` +
      `(${filesPatched} chunk${filesPatched > 1 ? 's' : ''}).\n`,
  );
};

const buildSsrManifest = (input: {
  distDir: string;
  clientDir: string;
  serverDir: string;
  output: AstroOutput;
  /** The project's `src/pages` folder, for {@link publicFileRoutes}. */
  pagesDir: string;
}): DeployManifest => {
  // P1.6: bare and subtree forms are emitted unconditionally for
  // prerendered routes; the `emitTrailingSlashRedirects` post-pass
  // produces the canonical 308 if the user wants one. The
  // `trailingSlash` mode is read at the top-level adapter and used
  // there, not here.
  const { distDir, clientDir, serverDir, output, pagesDir } = input;

  // bundle: dist/  — so the Lambda zip has `server/` and `client/` as
  // siblings; @astrojs/node's standalone runtime walks `import.meta.url`
  // up to find the `server/` segment, then resolves `client/` relative
  // to it. Pointing bundle at dist/server/ would lose the `client/`
  // prefix and the static-fallback inside the standalone server would
  // 404 every prerendered route.
  const manifest: DeployManifest = {
    version: 1,
    compute: {
      default: {
        type: 'http-server',
        bundle: distDir,
        entrypoint: path.posix.join(path.basename(serverDir), RUN_SH_FILENAME),
        serverEntry: path.posix.join(path.basename(serverDir), 'entry.mjs'),
        port: ASTRO_SERVER_PORT,
        placement: 'regional',
        runtime: FRAMEWORK_COMPUTE_RUNTIME,
      },
    },
    staticAssets: {
      directory: clientDir,
      immutablePaths: ['_astro/*'],
    },
    routes: [],
  };

  // Astro middleware is bundled into entry.mjs by the standalone
  // runtime — it runs inside the regional SSR Lambda on every request.
  // We deliberately do NOT set manifest.middleware: that field tells the
  // L3 to provision a separate Lambda@Edge viewer-request association,
  // which would (a) double-invoke (one Lambda@Edge + one regional
  // Lambda) and (b) collide with the CloudFront Function the L3 already
  // attaches to viewer-request for asset-prefix / build-id rewrites.

  // NOTE: Astro's image endpoint (`/_image`) is served by the standalone
  // server inside the SSR Lambda (it lives in `entry.mjs` alongside every
  // other route), so we deliberately do NOT set `manifest.imageOptimization`.
  //
  // We used to: it pointed a `type:'handler'` image Lambda at Astro's
  // `entry.handler` (an HTTP-server listener, not a native handler) and
  // emitted no route targeting `/_image`. The result was a fully dead
  // Lambda (1024 MB, reserved-concurrency 10) that received zero traffic —
  // CloudFront sent `/_image` to the catch-all SSR Lambda anyway — and that
  // would have crashed on the wrong invocation contract if it ever had been
  // wired. Letting `/_image` ride the SSR Lambda is correct: Astro applies
  // its own `image.domains` / `image.remotePatterns` there at runtime.

  const errorPages = detectErrorPages(clientDir);
  if (Object.keys(errorPages).length > 0) {
    manifest.errorPages = errorPages;
  }

  const routes: RouteBehavior[] = [{ pattern: '/_astro/*', target: 'static' }];

  // Route prerendered HTML pages to the static (S3) origin so the SSR
  // Lambda doesn't burn invocations rendering frozen content.
  //
  // This runs for BOTH `hybrid` AND `server` output. Astro 5 deprecated
  // `output: 'hybrid'` — the modern way to mix static + dynamic is
  // `output: 'server'` with per-page `export const prerender = true`.
  // Such a build still emits the prerendered pages' HTML into
  // `dist/client/` (same as hybrid did), so gating this on `=== 'hybrid'`
  // missed every prerendered page in a `server` build, sending them all
  // through the catch-all Lambda. Walking `clientDir` for `*.html` works
  // for both modes: if there are no prerendered pages, the walk is empty
  // and we just emit the catch-all. (`static` mode never reaches here —
  // it uses `buildStaticManifest`.)
  //
  // Emit a `<urlPath>/*` static (S3) route per prerendered page, matching
  // the Nitro adapter. No count cap here: `renderKvsEntries` (kvs_router.ts)
  // enforces the route-table budget.
  if (output !== 'static') {
    const prerendered = fg.sync('**/*.html', {
      cwd: clientDir,
      ignore: ['index.html', '404.html', '500.html'],
    });
    const seen = new Set<string>();
    for (const html of prerendered) {
      const urlPath = htmlToUrlPath(html);
      if (urlPath === '/' || seen.has(urlPath)) continue;
      seen.add(urlPath);
      routes.push({ pattern: `${urlPath}/*`, target: 'static' });
    }
  }

  // The files Astro copies from `public/` into `dist/client/` (robots.txt,
  // favicons, downloads) are static too: route them to S3 so no front door
  // sends them through the SSR server (see `publicFileRoutes`).
  routes.push(...publicFileRoutes(clientDir, pagesDir, serverRouteSegments(serverDir)));

  routes.push({ pattern: '/*', target: 'default' });
  manifest.routes = dedupeRoutes(routes);

  return manifest;
};

/** The project's source directory: `srcDir` from astro.config (a path or a `file:` URL), default `<project>/src`. */
const resolveSrcDir = (projectDir: string, srcDir: string | URL | undefined): string => {
  if (srcDir instanceof URL) return srcDir.protocol === 'file:' ? fileURLToPath(srcDir) : path.join(projectDir, 'src');
  if (typeof srcDir === 'string' && srcDir.length > 0) {
    return srcDir.startsWith('file:') ? fileURLToPath(srcDir) : path.resolve(projectDir, srcDir);
  }
  return path.join(projectDir, 'src');
};

/** Root-level HTML files that are never a file route: the index (the server's `/`) and the error pages. */
const ROOT_AND_ERROR_HTML = new Set(['index.html', '404.html', '500.html']);

/**
 * Static (S3) routes for the top-level entries of an SSR build's
 * `dist/client/` that come from `public/`, so every front door serves them
 * from the assets bucket instead of the SSR server (which, behind a proxy
 * door, also caps a response at the door's limit — 1 MB behind an ALB).
 *
 *   - a file → `/<name>` (an exact path, so it never shadows a page; Astro
 *     itself serves a public file ahead of a page with the same path);
 *   - a folder → `/<name>/*`, only when no page can render under it: the
 *     folder holds no HTML (prerendered pages are routed one by one above),
 *     and `src/pages` has no `<name>` entry and no top-level dynamic page
 *     (`[slug].astro`, `[...path]/`), and no route in the server build's
 *     manifest starts with `<name>` or a dynamic segment (`segments`: routes an
 *     integration injects, i18n fallbacks). Otherwise the folder stays with
 *     the server, which serves its files as before. Without a readable
 *     `src/pages` no folder is routed.
 *
 * `_astro/` (hashed assets) is routed by the caller.
 */
const publicFileRoutes = (clientDir: string, pagesDir: string, segments: ReadonlySet<string> = new Set()): RouteBehavior[] => {
  if (!fs.existsSync(clientDir)) return [];
  let pageEntries: string[] | undefined;
  try {
    pageEntries = fs.readdirSync(pagesDir);
  } catch {
    pageEntries = undefined;
  }
  const hasDynamicTopLevelPage =
    (pageEntries?.some((name) => name.startsWith('[')) ?? true) || [...segments].some((seg) => seg.startsWith('['));
  const pageClaims = (name: string): boolean =>
    pageEntries === undefined ||
    hasDynamicTopLevelPage ||
    segments.has(name) ||
    pageEntries.some((entry) => entry === name || entry.startsWith(`${name}.`));
  const routes: RouteBehavior[] = [];
  for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
    if (entry.name === '_astro') continue;
    if (entry.isFile()) {
      if (ROOT_AND_ERROR_HTML.has(entry.name)) continue;
      routes.push({ pattern: `/${entry.name}`, target: 'static' });
      continue;
    }
    if (!entry.isDirectory()) continue;
    const holdsHtml = fg.sync('**/*.html', { cwd: path.join(clientDir, entry.name), dot: true }).length > 0;
    if (holdsHtml || pageClaims(entry.name)) continue;
    routes.push({ pattern: `/${entry.name}/*`, target: 'static' });
  }
  return routes;
};

/**
 * The first path segment of every route the server build knows, read from the
 * route data Astro serializes into `dist/server` (`"route":"/api/auth/[...auth]"`).
 * That list includes what `src/pages` doesn't show: routes an integration
 * injects (`injectRoute`) and i18n fallback routes. Used only to keep more
 * `public/` folders with the server, so a format it doesn't recognize just
 * leaves the `src/pages` check in charge.
 */
const serverRouteSegments = (serverDir: string): Set<string> => {
  const segments = new Set<string>();
  if (!fs.existsSync(serverDir)) return segments;
  for (const rel of fg.sync('**/*.mjs', { cwd: serverDir, ignore: ['**/node_modules/**'] })) {
    let source: string;
    try {
      source = fs.readFileSync(path.join(serverDir, rel), 'utf8');
    } catch {
      continue;
    }
    if (!source.includes('"route":"')) continue;
    for (const m of source.matchAll(/"route":"\/([^"/]*)/g)) {
      if (m[1]) segments.add(m[1]);
    }
  }
  return segments;
};

const detectErrorPages = (
  staticDir: string,
): Partial<Record<404 | 500, string>> => {
  const out: Partial<Record<404 | 500, string>> = {};
  if (fs.existsSync(path.join(staticDir, '404.html'))) {
    out[404] = '/404.html';
  }
  if (fs.existsSync(path.join(staticDir, '500.html'))) {
    out[500] = '/500.html';
  }
  return out;
};

const htmlToUrlPath = (relPath: string): string => {
  const normalized = relPath.replace(/\\/g, '/').replace(/\.html$/, '');
  let urlPath = '/' + normalized;
  urlPath = urlPath.replace(/\/index$/, '');
  return urlPath === '' ? '/' : urlPath;
};

/**
 * Walk the static asset dir and return the URL paths for prerendered
 * pages — used to seed `emitTrailingSlashRedirects`. Returns bare paths
 * with leading slash, no trailing slash. Empty when the directory
 * doesn't exist (SSR-only project with no prerender).
 */
const collectStaticPathsForRedirects = (clientOrDist: string): string[] => {
  if (!fs.existsSync(clientOrDist)) return [];
  const html = fg.sync('**/*.html', {
    cwd: clientOrDist,
    ignore: ['index.html', '404.html', '500.html'],
  });
  return html.map((rel) => htmlToUrlPath(rel)).filter((p) => p !== '/');
};

const dedupeRoutes = (routes: RouteBehavior[]): RouteBehavior[] => {
  const seen = new Set<string>();
  const out: RouteBehavior[] = [];
  for (const r of routes) {
    if (seen.has(r.pattern)) continue;
    seen.add(r.pattern);
    out.push(r);
  }
  return out;
};

const writeRunShWrapper = (serverDir: string): void => {
  const dest = path.join(serverDir, RUN_SH_FILENAME);
  fs.writeFileSync(dest, RUN_SH_SOURCE, { encoding: 'utf-8', mode: 0o755 });
};
