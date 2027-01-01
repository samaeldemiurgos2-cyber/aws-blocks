# @aws-cdk-blocks/hosting

Low-level CDK L3 constructs for deploying web applications on AWS
(S3, Lambda, WAF, monitoring, DNS), behind a front door of your choice:
CloudFront by default, an Application Load Balancer, Amazon API Gateway, an S3
website, or your own (see [Front doors](#front-doors)).

**AWS services:** Amazon CloudFront, Amazon S3, AWS Lambda and Amazon CloudWatch by default; AWS WAF when `waf` is enabled and Amazon Route 53 when `domain` is set. The front door can instead be an Application Load Balancer, Amazon API Gateway or an S3 website.

## When to use this package directly

Most apps use `Hosting` from `@aws-cdk-blocks/core`, which wraps these
constructs with the AWS CDK Blocks integration layer (route registry, config.json
generation, RPC prefix wiring). Use `HostingConstruct` directly for a CDK app
without an AWS CDK Blocks backend, or to pass a `DeployManifest` you built
yourself.

The `frontDoor` prop and its settings (front doors, caching, custom domains,
logging, monitoring) apply to both `Hosting` and `HostingConstruct`. The
`stacked` door and `await Hosting.create(...)` exist on `Hosting` only.

## Quick start

An adapter runs the framework build and returns a `DeployManifest`.
`HostingConstruct` provisions it.

```ts
import { App, Stack } from 'aws-cdk-lib';
import { nextjsAdapter } from '@aws-cdk-blocks/hosting/adapters';
import { HostingConstruct } from '@aws-cdk-blocks/hosting/constructs';

const app = new App();
const stack = new Stack(app, 'Web');

const manifest = nextjsAdapter({ projectDir: process.cwd() });
new HostingConstruct(stack, 'Hosting', { manifest });
```

| Adapter | Arguments | Input |
|---|---|---|
| `nextjsAdapter` | `{ projectDir, configPath?, skipBuild? }` | A Next.js app, built with OpenNext. `configPath` is a custom `open-next.config.ts`, relative to `projectDir`. |
| `nuxtAdapter`, `nitroAdapter` | `{ projectDir, preset?, buildCommand?, skipBuild? }` | A Nuxt app, or another Nitro app. `preset` overrides the Nitro preset. |
| `astroAdapter` | `{ projectDir, buildCommand?, skipBuild?, bodySizeLimit? }` | An Astro app. `bodySizeLimit` is the largest request body in bytes (default 20 MB). |
| `sveltekitAdapter` | `{ projectDir, buildCommand?, skipBuild?, bodySizeLimit? }` | A SvelteKit 2 app (see [SvelteKit: the supported version](#sveltekit-the-supported-version)). `bodySizeLimit` as for Astro. |
| `spaAdapter` | `projectDir, { buildOutputDir?, spaFallback? }` | An already built single-page app in `dist/`, `build/` or `out/`. `spaFallback: false` declares a multi-page static site. |

`skipBuild: true` reuses an existing build output.

`astroAdapter` applies the `redirects:` table of `astro.config` at the front
door. A source that ends in a rest parameter becomes a wildcard redirect, with
the matched tail spliced into the destination: `'/blog/[...slug]':
'/posts/[...slug]'` sends `/blog/a/b` to `/posts/a/b` and `/blog` to `/posts`.
Every other redirect with a route parameter (a single `[id]`, a parameter
before the last segment or inside one, several parameters) is left to Astro's
router: the server answers it in `output: 'server'`, and Astro's generated
redirect pages in `output: 'static'`. A rest-parameter redirect whose prefix
also has pages or `public/` files of its own (`src/pages/blog/index.astro`) is
left to Astro as well, since Astro serves those pages before the redirect.
A redirect from this table drops the query string of the request, as Astro
does; a `trailingSlash` redirect keeps it.

### Entry points

| Import from | Exports |
|---|---|
| `@aws-cdk-blocks/hosting` | `secret`, `config`, `getSecret`, `getConfig` and the marker codec. It imports no CDK, so SSR and runtime code can use it. |
| `@aws-cdk-blocks/hosting/constructs` | `HostingConstruct`, `HostingConstructProps`, `HostingDomainConfig`, `HostingWafConfig`, `generateBuildId`, `defineFrontDoor`, the manifest types (`DeployManifest`, `RouteBehavior`, `ComputeResource`), `FrameworkAdapterFn`, `HostingError`. |
| `@aws-cdk-blocks/hosting/adapters` | The adapters, `withComputeTarget`, `LAMBDA_WEB_ADAPTER_SUPPORTED_REGIONS`. |
| `@aws-cdk-blocks/hosting/error` | `HostingError`. |

### Props (`HostingConstructProps`)

| Prop | Type | Default | Description |
|---|---|---|---|
| `manifest` | `DeployManifest` | required | The adapter's output. |
| `frontDoor` | `'cloudfront'`, `'none'` or `{ kind?, features?, … }` | `'cloudfront'` | The public entry point and its settings. See [Front doors](#front-doors). |
| `compute` | object | | Overrides for the compute: `type` (`'lambda'` or `'web-function'`, default `'lambda'`), `webFunction`, `memorySize`, `timeout` (a `Duration` or seconds), `reservedConcurrency`, `provisionedConcurrency`, `imageOptimization.reservedConcurrency`, `revalidation.reservedConcurrency`, `logRetention`, `environment`, `warmup: { rate }`, `tracing: { otelEndpoint, otelHeaders?, serviceName? }`. |
| `environment` | `Record<string, string \| ManagedValue \| ISecret \| IParameter>` | | Environment variables for all compute functions. See [Secrets & config](#secrets--config). |
| `secretStore`, `configStore` | `KindStoreOptions` | | Prefix, stage and cache settings. Before deploying, check the [region, prefix and stage limits](#region-prefix-and-stage-limits). |
| `storage` | object | | `encryption` (`'S3_MANAGED'` or `'KMS'`), `encryptionKey`, `retainOnDelete`, `buildRetentionDays` (default 30), `deployIntervalDays`, `inventory: { enabled }`, `deployment: { memoryLimit, ephemeralStorageMiB }` (the asset-upload Lambda, default 1024 MiB each). |
| `errorPages` | `{ notFound?, serverError? }` | | Paths of the 404 and 500 HTML files, relative to the project root. |
| `buildCache` | `{ enabled, bucket? }` | | An S3 bucket for framework build caches. Created unless `bucket` is given. |
| `backendApi` | `{ url, paths? }` | | The backend API a door other than CloudFront and `'none'` proxies on the app's origin. `url` ends in `/cdk-blocks/api`; `paths` adds raw routes to `/cdk-blocks/*`. |
| `skipImageOptimization` | `boolean` | `false` | Builds no image-optimization function, even when the manifest declares one. |
| `inPlaceBuild` | `boolean` | `false` | For a manifest whose `buildId` stays the same while the build is unchanged: the door's cutover does not wait for the uploads. For throwaway environments only. The CloudFront door ignores it. |
| `skipRegionValidation` | `boolean` | | Skips the Region checks for WAF, ACM, the Lambda Web Adapter, Web Functions and logging v2. |
| `edgeStackId` | `string` | CDK's `edge-lambda-stack-<hash>` | Construct id of the `us-east-1` stack that holds Lambda@Edge functions when the stack is in another region. |
| `domain`, `waf`, `logging`, `monitoring`, `skewProtection`, `cdn` | | | Deprecated aliases of `frontDoor.features` settings. See [Settings per door kind](#settings-per-door-kind). |

## Front doors

The front door is the public entry point in front of the app: it exposes one
address and routes each request to the static assets, the server-rendering
compute, image optimization, or the backend API. Pick it with the `frontDoor`
prop (on `HostingConstruct`, or on `Hosting` from `@aws-cdk-blocks/core`):

| `frontDoor` | What serves the app |
|---|---|
| omitted / `'cloudfront'` / `{ features }` | The global CloudFront CDN (default): edge cache, WAF, custom domain, streaming, skew protection. |
| `{ kind: 'alb' }` | A regional Application Load Balancer (no CDN): asset-proxy Lambda, SSR/image Lambda targets, same-origin API forwarder; regional WAF, access logs and alarms; HTTPS at your domain with `certificate` + `features.domain`. SSR responses are buffered. No edge cache: `s-maxage` and `stale-while-revalidate` store nothing (see [Caching](#the-alb-and-api-gateway-doors-rules-and-limits)). |
| `{ kind: 'apiGateway', api?: 'http' \| 'rest' }` | Amazon API Gateway (no CDN, no VPC, scale-to-zero). `'http'` (default) buffers SSR responses. `'rest'` streams them, but needs a custom `domain`: its own URL carries the `/prod` stage, which the app's root-relative links miss, so synth fails without one (`RestFrontDoorNeedsDomainError`). No edge cache: `s-maxage` and `stale-while-revalidate` store nothing (see [Caching](#the-alb-and-api-gateway-doors-rules-and-limits)). |
| `{ kind: 'stacked', edge: 'cloudfront', router: 'alb' }` | A CloudFront edge in front of a full ALB router (`Hosting` from `@aws-cdk-blocks/core` only): static routes come straight from S3 at the edge, the API and dynamic routes go through the ALB, which admits only the edge. |
| `'none'` | No front door: a public S3 website bucket (HTTP only, static sites only; the client calls the API cross-origin). |
| `{ kind: 'custom', door }` | Your own door (see [Bring your own front door](#bring-your-own-front-door)). |

**Where TLS ends on each door.** The viewer hop is the browser → the door; the
origin hop is the door → what serves the request. The secret header is what a
locked origin requires on every request, so it only answers its own door.

| Door | Viewer TLS | Origin-hop TLS | Secret header |
|---|---|---|---|
| CloudFront (default) | HTTPS (HTTP redirects to HTTPS; TLS 1.2+ with a custom `domain`) | HTTPS: S3 through origin access control, Lambda function URLs through origin access control, and the API Gateway REST APIs in front of the server and the image optimizer | `Referer` carrying a Secrets Manager secret, which each server-origin REST API's resource policy requires (plus the `x-blocks-front-door` marker); over HTTPS only |
| `stacked` (CloudFront edge over an ALB router) | HTTPS at the edge (HTTP redirects to HTTPS) | Static routes: HTTPS to S3 (origin access control). Edge → router: HTTPS :443 with a router `certificate` and `features.router.domain`, otherwise plain HTTP :80 (see [the stacked door](#the-stacked-door)) | `x-blocks-origin-verify` carrying a Secrets Manager secret, which every listener rule requires |
| `alb` | HTTPS with `certificate` and `features.domain` (TLS 1.2+, post-quantum key exchange preferred; port 80 redirects to 443), otherwise plain HTTP :80 | None on the network: the ALB invokes its Lambda targets through the Lambda service, and the asset proxy reads S3 over HTTPS | None: the standalone ALB door is public by design |
| `apiGateway`, `api: 'http'` | HTTPS only (the `execute-api` endpoint, or a custom `domain`) | None on the network: API Gateway invokes Lambda through the Lambda service | None |
| `apiGateway`, `api: 'rest'` | HTTPS only, at the required custom `domain` (TLS 1.2+, post-quantum key exchange preferred) | None on the network: API Gateway invokes Lambda through the Lambda service | None |
| `'none'` | None: S3 website endpoints are HTTP only | None: the website bucket serves the files itself | None: the bucket is public read |

Each REST API a door creates (the server-origin and image-optimizer REST APIs behind CloudFront, and the `apiGateway` door with `api: 'rest'`) also accepts only TLS 1.2 or later on its own `execute-api` endpoint, which stays reachable next to CloudFront or a custom domain: `SecurityPolicy_TLS13_1_2_PQ_2025_09` (post-quantum key exchange preferred) with the `BASIC` endpoint access mode. The HTTP API door's `execute-api` endpoint accepts only TLS 1.2 already.

A bring-your-own door (`{ kind: 'custom', door }`) decides all three itself.

**Sandbox-only options.** Some plain-HTTP shapes synthesize only in a sandbox
deploy (the `sandboxMode` context the sandbox scripts pass); a production
deploy fails synth, and a sandbox deploy warns:

| Shape | Production synth | Production synth with `allowPlainHttp: true` | Sandbox synth |
|---|---|---|---|
| `{ kind: 'alb' }` without `certificate` + `features.domain`, with an API | Fails: `PlainHttpFrontDoorError` | Warns: `@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction`; `Auth` issues its session cookie without `Secure` | Warns: `@aws-cdk-blocks/hosting:PlainHttpFrontDoor` |
| `{ kind: 'custom', door }` whose URL is `http://`, with an API | Fails: `PlainHttpFrontDoorError` | Warns: `@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction`; `Auth` issues its session cookie without `Secure` | Warns: `@aws-cdk-blocks/hosting:PlainHttpFrontDoor` |
| `stacked` with an internet-facing router and no router `certificate` + `features.router.domain` | Fails: `OriginSecretOverPlainHttpError` | Warns: `@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction` (the origin secret crosses the edge → router hop in cleartext) | Warns: `@aws-cdk-blocks/hosting:OriginSecretOverPlainHttp` and `@aws-cdk-blocks/hosting:StackedRouterPlainHttp` |

> [!WARNING]
> `allowPlainHttp: true` turns off a production safeguard. Sign-in, session
> cookies and every RPC (and, on the stacked door, the router's origin secret)
> travel in cleartext, and `Auth`'s session cookie has no `Secure`: anyone who
> can read or alter traffic on that path can steal a session. Use it in
> production only when the whole network path is trusted. It changes nothing
> in a sandbox deploy, which already only warns. See
> [Running a plain-HTTP door in production](#running-a-plain-http-door-in-production).

`'none'` is not sandbox-only: it serves static sites with no same-origin API,
and warns in every stage (`@aws-cdk-blocks/hosting:PlainHttpFrontDoor`, see
[the `'none'` door](#the-none-door)). An ALB door without a certificate and
without an API synthesizes in every stage.

### Running a plain-HTTP door in production

`allowPlainHttp: true` on the door (default `false`) lets a production deploy
synthesize a shape from the table above. Use it for an `internal` ALB reached
only inside a trusted private network, or for a door whose TLS is ended
upstream by a corporate proxy or another load balancer:

```ts
import { Annotations } from 'aws-cdk-lib';

// An internal ALB reached only inside your network (`vpc`: your ec2.IVpc with private subnets).
new Hosting(stack, 'Hosting', {
  root: '.',
  api: stack,
  frontDoor: { kind: 'alb', internal: true, vpc, allowPlainHttp: true },
});
// Or: { kind: 'custom', door, allowPlainHttp: true }
// Or: { kind: 'stacked', edge: 'cloudfront', router: 'alb', allowPlainHttp: true }

// After reviewing the warning, acknowledge it:
Annotations.of(stack).acknowledgeWarning('@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction');
```

- A production synth with the option warns
  `@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction`. A sandbox deploy behaves
  as without the option.
- On the `stacked` door the browser still reaches the edge over HTTPS. Only
  the edge → router hop is plain HTTP: anyone who reads the
  `x-blocks-origin-verify` secret there can reach the router directly, past
  the edge and its web ACL. Prefer `internal: true` (a VPC origin, on the AWS
  network) or a router `certificate`.
- A value other than `true` or `false` fails synth with
  `InvalidFrontDoorOptionError`.
- The option has no effect on a door that serves HTTPS, or on `'none'`, which
  takes no options.

**`Auth` behind a plain-HTTP door.** A browser discards a `Secure` cookie set
over plain HTTP.

- In a sandbox deploy, or with `allowPlainHttp: true`, `Auth` issues its
  same-origin session cookie without `Secure` behind an `alb` or `custom`
  door served over HTTP. `Hosting` registers `BLOCKS_ALLOW_PLAIN_HTTP` in the
  backend's config for the option.
- Otherwise sign-in fails with `InsecureTransportException`
  (`AuthErrors.InsecureTransport`, HTTP 500) before any session is stored, and
  no `Set-Cookie` line is written. Sign-out and account deletion still clear
  the cookie.
- Behind the `stacked` door the session cookie keeps `Secure`: the edge is
  HTTPS.

### `frontDoor` validation

`frontDoor` is checked at synth:

| Mistake | Error |
|---|---|
| A value that is not a front door (`'alb'` as a string, `{ kind: 'ALB' }`) | `UnsupportedFrontDoorError` |
| An option the kind doesn't take, or a value of the wrong shape (`api: 'REST'`, an ARN string as `certificate`) | `InvalidFrontDoorOptionError` |
| An unknown key inside a `features` setting (`waf: { enable: true }`) | `InvalidFrontDoorSettingError` |

### What needs the CloudFront door

- `'none'` serves static files only: an app with a server fails synth with
  `UnsupportedFrontDoorError`.
- `compute: { type: 'web-function' }` (AWS Lambda Web Functions) works with the
  CloudFront door only. Every other door routes to Lambda functions, so synth
  fails with `UnsupportedComputeFrontDoorError`.
- Next.js middleware (`middleware.ts`) runs inside the server function by
  default: OpenNext bundles it there, so it runs for the requests the server
  function handles, behind every door, the API Gateway HTTP API door (and
  `HostingPresets.preview`) included. Routes with `export const runtime =
  'edge'` are built as separate functions that don't include the middleware,
  so it doesn't run for them (with `edgeRoutes: 'regional'`, as in
  `HostingPresets.preview`, the door routes those paths straight to their
  function). Gate those routes inside the route handlers. Only a hand-written
  `open-next.config.ts` with `middleware: { external: true }` builds the
  middleware as a separate Lambda@Edge function, which only the CloudFront
  door runs. Behind any other door synth then fails with
  `MiddlewareNeedsCloudFrontDoorError` rather than deploying the app with its
  middleware (and any route gating it does) skipped.
- A Lambda@Edge compute behind any other door fails synth with
  `EdgeRouteNeedsCloudFrontDoorError`.

### Streaming and buffered servers

A streaming server handler (Next.js through OpenNext, or Nitro's `aws-lambda`
preset with `awsLambda.streaming: true`) answers only through a door that
streams. Behind a door that invokes the server without streaming, synth fails
with `StreamingServerNeedsStreamingDoorError`. A Lambda Web Adapter server
(Astro, SvelteKit, Nitro's `node-server`) works behind every door.

| Door | Invokes the server | Next.js | Nitro `aws-lambda` preset |
|---|---|---|---|
| CloudFront; `apiGateway` with `api: 'rest'` | Streaming or buffered, as it was built | Works | Works with `awsLambda.streaming` on or off |
| `apiGateway` with `api: 'http'` | Buffered | Works with the HTTP API build profile that core `Hosting` selects. A default streaming build fails synth | Works with `awsLambda.streaming` off; fails synth with it on |
| `alb`, `stacked` | Buffered | Fails synth | Works with `awsLambda.streaming` off; fails synth with it on |
| `custom` | As the door's `serverResponse` declares (default `'streaming'`) | Works with `'streaming'`; fails synth with `'buffered'` | Works with `'streaming'`, or with `awsLambda.streaming` off |

### Error pages with `httpErrorStatus`

The CloudFront door maps 403 / 404 to a not-found page when the app has one
(`errorPages.notFound`, or a static build's own `404.html`) and, for a
multi-page static site with no server and no 404 page of its own, to the
default AWS CDK Blocks page. The mapping applies to every path the distribution
serves, the proxied API (`/cdk-blocks/*`) included. The API answers every
call with HTTP 200 unless an `ApiNamespace` sets `httpErrorStatus: true`
(`@aws-cdk-blocks/core`), which answers a 4xx `ApiError` with that status. Its
403 / 404 would then reach the browser as the HTML page instead of the
JSON-RPC error. `Hosting` from `@aws-cdk-blocks/core` fails synth when it sees
both (`HttpErrorStatusErrorPagesError`, naming the namespaces and the mapped
codes). Remove the 4xx error pages (`errorPages.notFound`, a build's own 404
page), or leave `httpErrorStatus` off for those namespaces.

For an app with a server, the CloudFront door maps only 502 and 504 to the
built-in page; every other 5xx reaches the client as CloudFront receives or
generates it. CloudFront error responses apply to every path, the API
included. Per status:

| Status | Response |
|---|---|
| 500 | Usually the server's own response (an API route's JSON error, the framework's error page). A 500 that API Gateway answers in front of the server passes through as well: when Lambda rejects the invocation (for example because the function is throttled), the client gets the gateway's `{"message": "Internal server error"}` JSON. With `errorPages.serverError`, that page instead, on every path |
| 501, 503 | The server's own response. A 503 that CloudFront generates itself (a CloudFront Function or Lambda@Edge execution error or limit, on the router, the middleware or a `runtime: 'edge'` route) carries CloudFront's default error body. The router's own 503 while its route table hasn't reached the edge has no body (below) |
| 502, 504 | The built-in "Service Temporarily Unavailable" page, which CloudFront also uses when the server function fails, returns an invalid response or times out. A 502 or 504 body that the server or the backend sends itself is replaced too, for example the backend's `HandlerTimeoutError` RPC response, which then reaches the client without its name |

The error caching minimum TTL is 0 for all of these statuses, so a response
without caching headers is not cached. A response that sets `max-age`,
`s-maxage` or `Expires` is cached for that time (see the error caching note
under [SSR caching & cache-key credentials](#ssr-caching--cache-key-credentials)).
An app without a server maps 500, 502, 503 and 504 to `errorPages.serverError`
when it sets one.

Until the router's route table has reached an edge location, or when the edge
can't read it, the CloudFront door's router answers
the requests it routes with an empty `503 Service Unavailable`, `Cache-Control: no-store`
and `Retry-After: 5`, with or without a server. CloudFront doesn't cache that
response and doesn't replace it with an error page, so the site serves
normally as soon as the routes arrive. On a site's first deploy this lasts for
tens of seconds after the distribution starts serving: the deploy writes the
route table to the CloudFront KeyValueStore last, and CloudFront then takes a
few seconds to copy it to every edge location.

Through `Hosting` (`@aws-cdk-blocks/core`), `errorPages` is not used when the
framework build ships error pages of its own (for example an Astro or
SvelteKit build with a prerendered `404.html`): the build's pages apply
instead. On the CloudFront door, an app with a server then maps no 500, and a
static app maps 500 only to the build's own `500.html`.

The stacked door, and a bring-your-own door that uses `cf.errorPages`, map
every 500 to the app's page instead: `errorPages.serverError`, else a
`500.html` the framework build ships. A server's 500 body, an API route's
JSON error included, then reaches the client as that page.

### Settings per door kind

Each door kind takes its settings as `features`, typed for that kind: a
setting the chosen door doesn't implement does not compile. `{ features }`
with no `kind` is the CloudFront default with settings.

```ts
frontDoor: { features: { waf: { enabled: true }, priceClass: PriceClass.PRICE_CLASS_ALL } }
frontDoor: { kind: 'alb', certificate, features: { domain: { domainName: 'app.example.com', hostedZone: 'example.com' }, waf: { enabled: true } } }
frontDoor: { kind: 'apiGateway', api: 'rest', features: { domain: { domainName: 'app.example.com', hostedZone: 'example.com' } } }
frontDoor: { kind: 'alb', features: { geoRestriction: { type: 'allowlist', countries: ['US'] } } } // ✗ type error
```

`waf` takes `{ enabled: true }` (and an optional `rateLimit`) for a
rate-limited web ACL built for you, or `{ webAclArn }` for a web ACL of your
own; with `webAclArn`, `enabled` is not needed. The CloudFront and ALB doors
attach your web ACL and build none, whatever `enabled` says; a custom door
receives `enabled` as written (`false` when omitted). An empty `webAclArn`
without `enabled` fails synth.

| Setting | CloudFront | ALB | API Gateway | Custom (BYO) |
|---|---|---|---|---|
| `domain` | ✓ (certificate in us-east-1, aliases, Route 53 records, `wwwRedirect`) | ✓ (regional certificate, HTTPS listener, :80 → :443 redirect, Route 53 alias records; no `wwwRedirect`) | ✓ (regional; no `wwwRedirect`) | ✓ |
| `waf` | ✓ (CLOUDFRONT-scoped web ACL; `enabled` fails synth in a known region outside us-east-1, `webAclArn` works from any region) | ✓ (REGIONAL web ACL) | – | ✓ |
| `logging` | ✓ | ✓ (the ALB's own logs: off unless set) | – | ✓ |
| `monitoring` | ✓ | ✓ (`enabled` only: ALB 5xx and latency alarms, on unless `enabled: false`, no topic or subscriptions) | – | ✓ |
| `skewProtection` | ✓ | – | – | ✓ |
| `geoRestriction` | ✓ | – | – | ✓ |
| `priceClass`, `contentSecurityPolicy`, `ssrDefaultTtl`, `cacheKeyCookies`, `cacheKeyHeaders`, `responseHeadersPolicy`, `quotas`, `serverOrigin` | ✓ | – | – | – |

AWS WAF creates CLOUDFRONT-scoped web ACLs only in us-east-1, so on the
CloudFront door `waf: { enabled: true }` deploys only to us-east-1. Synth
fails with `WafRegionError` when the stack's region is known (an explicit
`env.region`) and outside us-east-1, and region validation isn't skipped. A
stack without an `env` region (the scaffolded templates create one) skips the
check: it synthesizes in any region, and outside us-east-1 the failure comes at
deploy instead.
For a stack in another region, create the web ACL in a us-east-1 stack of your
own (with `crossRegionReferences: true` on both stacks, or by passing the ARN as
a string) and pass its ARN as `waf: { enabled: true, webAclArn }`: an ARN is
attached as is, from any region.

- `skewProtection` keeps a returning visitor on the build their page came
  from, through a build-pin cookie (`__dpl`) that the edge router sets on HTML
  responses and reads on asset requests. `maxAge` (default 86400 seconds) is
  how long a pin holds. `hostPrefix: true` names the pin `__Host-dpl` and sets
  it with `Secure`, so when apps are served at sibling addresses under one
  registrable domain, a page on one of them can't plant a pin for another (a
  browser accepts a `__Host-` cookie only from the exact host, over HTTPS,
  with `Path=/` and no `Domain`). Turning it on or off drops existing pins
  once. On a custom door, `input.features.skewProtection.hostPrefix` tells the
  door to do the same.
- On the CloudFront door, the `monitoring` alarms notify no one until you
  set `monitoring.subscriptions` (for example an on-call email). See
  [CloudFront 5xx alarm outside us-east-1](#cloudfront-5xx-alarm-outside-us-east-1)
  for an example, and [Alarm topic cost](#alarm-topic-cost) for what the
  alarm topic costs.
- `geoRestriction.type` is `'allowlist'` or `'denylist'`. The legacy
  `'whitelist'` / `'blacklist'` mean the same. Any other value fails synth
  with `InvalidFrontDoorSettingError`.
- The asset bucket's own access logs are on by default on every door;
  `logging: { enabled: false }` turns them off.
- The door's own options (`vpc`, `internal`, `certificate`, `api`, `door`,
  `wiringCheck`, `allowPlainHttp`) sit beside `features`.
- On the ALB, a `certificate` needs `features.domain` (synth fails with
  `AlbCertificateNeedsDomainError` otherwise). A certificate can't cover the
  ALB's own `*.elb.amazonaws.com` name, so that domain is the app's URL (the
  trusted origin and the CORS origin).
- The stacked door takes its settings per layer:
  `features: { edge: { waf: { webAclArn }, contentSecurityPolicy }, router: { domain, waf, logging, monitoring } }`.
  The edge takes your CLOUDFRONT-scoped web ACL, the ALB router a REGIONAL
  one.
- `'none'` takes no settings.

**Deprecated top-level props.** `domain`, `waf`, `logging`, `monitoring`,
`skewProtection` and the `cdn.*` settings are deprecated aliases of the
`frontDoor.features` settings of the same name (`cdn.priceClass` is
`features.priceClass`; `cdn.webAclArn` is `features.waf.webAclArn`). They are
merged into the effective `frontDoor.features`. With `frontDoor` omitted or set
to `'cloudfront'`, moving each alias to its corresponding feature preserves the
synthesized template.

- Setting a setting both ways fails synth with
  `FrontDoorSettingConflictError`.
- A top-level prop the chosen kind doesn't implement (for example
  `cdn.geoRestriction` with `{ kind: 'alb' }`) fails synth with
  `UnsupportedFrontDoorSettingError`.

**The API on the app's origin.** Every door except `'none'` serves the API on
the app's own origin: `/cdk-blocks/*` (RPC and sign-in) and each of the
backend's raw routes registered before `Hosting`
(`DoorInput.origins.api.paths`). `ApiUrl` (what native clients call) depends
on the backend's `apiFrontDoor`:

| `apiFrontDoor` | Door | `ApiUrl` |
|---|---|---|
| `'cloudfront'` | CloudFront or stacked | The door's URL. The backend builds no distribution of its own. |
| `'cloudfront'` | ALB, API Gateway or bring-your-own | The backend's own distribution. |
| `'apigateway'` (default) | Any | The backend's own API Gateway URL. |

**The host the server sees.** Behind every built-in door, Hosting rewrites
each request before the server sees it, from the headers the door itself sets
or appends: `Host` and `x-forwarded-host` both name the public host,
`X-Forwarded-For` holds only the client's address, and `x-forwarded-proto` is
the viewer's scheme. Behind the CloudFront and stacked doors, a Lambda event's
`requestContext.identity.sourceIp` (REST) or `requestContext.http.sourceIp`
(HTTP API) is the client's address too; behind API Gateway it already is.
What each door is trusted for:

| Door | Public host from | Client address from | Scheme from |
|---|---|---|---|
| CloudFront | `x-forwarded-host`, which the router sets from the viewer's `Host` over any value the client sent | `x-blocks-viewer-ip`, which the router sets from the viewer's address over any value the client sent | always `https` (every server route redirects HTTP to HTTPS) |
| Stacked | `x-forwarded-host`, which the edge sets the same way | `x-blocks-viewer-ip`, which the edge sets the same way | always `https`, also when the edge → router hop is plain HTTP |
| ALB | `Host` | the right-most `X-Forwarded-For` entry (the ALB appends its peer) | `x-forwarded-proto` (the ALB's listener) |
| API Gateway | `Host` (the API's domain or the custom domain) | the event's `sourceIp`, API Gateway's own peer (a Lambda Web Adapter server reads it from the adapter's `x-amzn-request-context` header) | `x-forwarded-proto` |

Values a client sends in `X-Forwarded-For` (or `x-blocks-viewer-ip`) are never
used, and `x-blocks-viewer-ip` never reaches the server. A client-sent
`x-forwarded-host` never reaches the server behind the ALB and API Gateway
doors. Each server origin admits only its door (the CloudFront door's
origin-verify header and origin access control, the stacked router's edge
header), so a request that skips the door can't supply these values. When a
request carries no value from the door (the Lambda Web Adapter's readiness
check, for one), `X-Forwarded-For` is the address the server itself saw.
Behind a bring-your-own door, with `frontDoor: 'none'`, and for a server the
SSR cache guard can't be installed in front of (the
`SsrCacheGuardNotInstalled` warning), requests reach the server as the door
sent them.

Per framework:

- Next.js (OpenNext) and SvelteKit read the public host and scheme as they are.
  SvelteKit's `getClientAddress()` reads `X-Forwarded-For` (`ADDRESS_HEADER`,
  `XFF_DEPTH=1`), on Lambda and on Web Functions. Where requests aren't
  rewritten (a bring-your-own door, `'none'`, or the guard not installed),
  Hosting drops those two variables, so `getClientAddress()` reads the socket
  as before (adapter-node would otherwise throw on a request without
  `X-Forwarded-For`).
- Nitro (Nuxt) reads the public host from `Host`, so `useRequestURL()` is the
  public URL. For the client's address, use
  `getRequestIP(event, { xForwardedFor: true })`.
- Astro trusts none of these headers until `security.allowedDomains` names the
  host: until then, `Astro.url` is `http://localhost:<port>/…` and
  `Astro.clientAddress` the local proxy's. Add your domain (and, for the
  default URL, the door's: `{ hostname: '**.cloudfront.net', protocol: 'https' }`,
  `{ hostname: '**.execute-api.<region>.amazonaws.com', protocol: 'https' }` or
  `{ hostname: '**.elb.amazonaws.com' }`). Astro then reads the address from
  `X-Forwarded-For`, which holds only the client's.
- Any other Node.js HTTP server (Lambda Web Adapter or Web Function) sees the
  rewritten headers.

Behind the ALB, multi-value headers are on, so several `Set-Cookie` headers
survive.

### Query strings on redirects

These rules hold for every redirect that a built-in door answers.

- **Within the app, the query is kept.** `/old?code=1` goes to `/new?code=1`,
  before any `#`. A redirect from the `redirects` table of `astro.config`
  drops it, as Astro does.
- **To another site, the query is dropped**, because it can hold a sign-in
  code or a token. Another site is a destination that a browser may resolve to
  another origin. That includes every destination with a scheme (`https://…`,
  in any case), so an absolute URL on your own domain drops the query too:
  write the path instead. (Don't write `//example.org/…`: it drops the query,
  but becomes the path `/example.org/…` on your site.) This differs from Nitro
  and Next.js, whose own servers send the query to other sites, and they still
  do for a redirect the front door leaves to them (every Next.js redirect to an
  absolute URL).
- **A destination with a query of its own is merged with the request's.** For a
  key in both the request's value wins, as in Nitro. When the request's query
  is too long to compare (its length in characters times the number of
  parameters in the destination is over 2,000), both values are kept. A Next.js
  redirect whose destination has a query is left to the Next.js server, where
  the destination's value wins, unless the front door answers another redirect
  that also matches: with `/shop/sale` → `/store?view=sale` and then
  `/shop/:path*` → `/store/:path*`, `/shop/sale` goes to `/store/sale`.
- **`dropQuery` changes this for one redirect** in a custom manifest: `false`
  keeps the query, also to another site, and `true` drops it.
- **Doors differ in two details.** Behind an ALB (the stacked door's router
  too), a repeated query key keeps only its last value. An ALB and a REST API
  send a key without a value (`?flag`) as `?flag=`.

### The ALB and API Gateway doors: rules and limits

**Static files.** As on the CloudFront door, a missing file 404s (the SPA
fallback is for extensionless paths only), and each file keeps the
`Cache-Control` it was uploaded with. The body differs: the asset proxy
answers a miss with the app's 404 page (see error pages below), or a plain
`Not Found` (`text/plain`) when there is none. The CloudFront door serves
files straight from S3, so where it has no 404 page to map the miss to (an app
with a server and no `errorPages.notFound`, or an SPA whose build ships no 404
page), the miss gets S3's own `NoSuchKey` error: a `404` with an
`application/xml` body that names the requested key under the build's prefix
(`builds/<buildId>/…`) and carries S3's request ids. That is a known
limitation, not a leak: the bucket stays private behind origin access control,
the build id already appears in asset URLs, and the request ids grant no
access. A server app's own not-found page (the one its framework renders)
covers page routes only: a missing file under the framework's asset paths
(`/_next/static/…`, `/assets/…`) goes to S3 and never reaches the server. The
asset proxy also:

- percent-decodes the path (`/My%20Resume.pdf`), and answers 400 for a dot
  segment, an encoded slash or backslash, or a malformed escape;
- gzips text, JSON, JavaScript, SVG and similar files of 1 KiB or more for a
  client that accepts it (`Vary: accept-encoding`);
- returns `ETag` and `Last-Modified`, and answers a matching `If-None-Match` /
  `If-Modified-Since` with a body-less 304;
- answers a single byte range (`Range: bytes=0-9`, `bytes=500-`, `bytes=-500`)
  with a 206 and `Content-Range`, read from S3 as that range and never gzipped.
  A range longer than the door's response limit allows, including a browser's
  first media request `bytes=0-`, is shortened to what fits and the client asks
  for the rest, so media seeking and resumable downloads work for files of any
  size (see **Size and time limits** below).
  A range no byte of the file satisfies (past the end, `bytes=-0`) is a 416.
  Several ranges, a malformed range, or an `If-Range` naming another version of
  the file get the whole file (200). File responses carry `Accept-Ranges: bytes`;
- on the REST API door, a static `HEAD` that does not accept gzip reads S3
  metadata with `HeadObject`, ignores `Range`, and returns the stored length
  without fetching the body. ALB, HTTP API, and requests that accept gzip
  still pass the GET representation to the gateway so it can report the
  right length when the response fits the gateway's limit;
- adds `Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`
  and `Referrer-Policy` to every response (an app header rule of the same name
  wins). Server and API responses don't pass the proxy and don't get them.

**The build cutover.** The asset proxy's environment names the build
(`builds/<buildId>`), and it changes only after every upload of the build —
the resolved runtime config included — has landed, so the previous build keeps
serving until then. There is no skew protection on these doors: a tab opened
before a deploy that later loads a code-split chunk of the previous build gets
a 404. Old builds are kept (rollback works); they are not tagged for the
lifecycle rule as on the CloudFront door, so they are kept until you remove
them.

**Redirects, headers and error pages.** The app's redirects, per-pattern
response headers and error pages are applied by the door's asset proxy (and,
on the ALB, the headers also by the API forwarder) with the CloudFront door's
semantics, using the same matching code:

- redirects: first match wins, a wildcard destination gets the matched tail
  (`/old/*` → `/new/*`), and the status is kept exactly (301, 302, 307, 308).
  A spliced target's leading slashes or backslashes collapse to one slash,
  so `/old//evil.example` never becomes `Location: //evil.example`. For the
  query string, see [Query strings on redirects](#query-strings-on-redirects).
  Each redirect source routes to the asset proxy through an ALB listener rule,
  an HTTP API route or a REST resource. A Nuxt / Nitro `redirect` route
  rule sends what Nitro sends: `'/blog/**': { redirect: '/posts/**' }`
  redirects `/blog/a/b` to `/posts/a/b`, a destination without `/**` is
  sent as written (plus the query, within the app), and the status defaults to
  307. A rule the door can't reproduce (a destination ending in a single `*`)
  is left to the Nitro server;
- header rules: every matching rule is added to a successful response, a
  `304 Not Modified` included (not to a redirect or an error, as at the
  CloudFront edge);
- error pages: a missing static file answers with the 404 page (status 404),
  an S3 failure with the 500 page (status 500). The 404 page is the app's
  `errorPages.notFound`, else the framework build's, else, for a multi-page
  static site that ships none (Astro `output: 'static'` without a 404 page),
  AWS CDK Blocks' default "404 — Page Not Found" page, as on the CloudFront door.
  An SPA keeps its `index.html` fallback.

**Compression.** Only static files are compressed on these doors (by the
asset proxy, above), with one exception: a Next.js server on Lambda
(`compute.type: 'lambda'`) behind `apiGateway` with `api: 'rest'` gzips its
own streamed responses for clients that accept gzip, and adds
`Vary: Accept-Encoding`. A response without a body (a `HEAD` request, or a
`1xx`, `204`, `205` or `304` status) is sent uncompressed, with its headers
as the app set them. Nothing else compresses server-rendered (SSR) responses
or the backend API: these doors have no CDN in front of the server, so
responses reach the browser as the server wrote them. A Lambda Web Adapter
server (Astro, SvelteKit, Nitro's `node-server` preset) can compress in the
server: gzip (or Brotli) the body when the request's `Accept-Encoding` allows
it, and set `Content-Encoding` and `Vary: Accept-Encoding` on the response
(for example in a response middleware or hook of your framework). Don't
compress in the server for the event-handler builds:

- Next.js on Lambda: OpenNext's streaming wrapper sets `Content-Encoding`
  itself and replaces the one your app sets, so a body the app compresses
  would be compressed twice.
- Nitro's `aws-lambda` preset (a Nuxt app on Lambda compute built without
  the `node-server` preset): its Lambda handler returns a
  body whose `Content-Type` is text, JSON, JavaScript or XML as a UTF-8
  string and ignores `Content-Encoding`, so a compressed body arrives
  corrupted and the browser can't decode it. To compress a Nuxt app's
  responses there, build it with the `node-server` preset (a Lambda Web
  Adapter server) and compress in the server.

On the CloudFront door, CloudFront
compresses server responses that carry a `Content-Length`, and a Next.js
server on Lambda (`compute.type: 'lambda'`, with OpenNext's default
`aws-lambda-streaming` wrapper) gzips its own streamed responses for viewers
that accept gzip. A Next.js Web Function streams without a `Content-Length`,
so its server responses are not compressed yet.

Responses the door sends straight to a function or the backend don't pass
through those proxies: server-rendered (SSR) and image-optimization responses,
and on API Gateway the API (proxied natively). Synth names exactly what is not
applied (`@aws-cdk-blocks/hosting:DoorRulesNotApplied`). The CloudFront door and
the stacked door's edge apply the rules to every response.

**Caching.** These doors have no edge cache: nothing between the browser and
the server stores a response. A route that sets `s-maxage` or
`stale-while-revalidate` (from app code, a header rule, or Nitro
`routeRules`) has no shared copy across visitors: each visitor's requests
reach the server (the browser's own cache still applies to `max-age`), and
its `Cache-Control` reaches the browser unchanged, where `s-maxage` means
nothing. Only a server-side cache spares the render. There is no
stale copy to serve on an error either (`stale-if-error`), and the SSR cache
guard has no shared cache to protect. Per framework:

| Framework | Behind the ALB and API Gateway doors |
|---|---|
| Nuxt / Nitro 2 | `routeRules` `swr` and `cache` still cache server-side in Hosting's S3 cache, so a cached route is served from the server function without re-rendering; `defineCachedEventHandler` uses that cache too when a route rule turns it on, otherwise it caches in memory per instance. No edge copy. |
| Nitro 3 without Nuxt (the `nitro` package, TanStack Start) | `swr` and `cache` rules cache in memory per instance, unless you set Nitro's `cache.driver: 'kv'` with a shared storage. No edge copy. |
| Next.js | ISR (`revalidate`) still regenerates through OpenNext's incremental cache (unless `incrementalRegeneration: false`), but every request reaches the server function. No edge copy. |
| Astro, SvelteKit | No server cache: every request renders. |

Synth warns once per app when its header rules ask a shared cache to store a
route (`s-maxage` above zero, or `stale-while-revalidate` / `stale-if-error`
on a `public` or `s-maxage` response, and neither `private` nor `no-store`;
the Nitro adapter emits these for `swr` and `cache.maxAge` route rules), naming the
routes (`@aws-cdk-blocks/hosting:NoEdgeCache`). It can't see a `Cache-Control`
the server sets at run time. For edge caching, use the CloudFront door or the
stacked door.

**Size and time limits.** The asset proxy returns each file base64-encoded (a
third larger; gzipped first when compressible) in its Lambda response, so a
file is capped by that response's limit:

| Door | Limit on the base64-encoded response | Largest file, about |
|---|---|---|
| ALB (Lambda target) | 1 MB | 750 KB (a compressible file: 750 KB gzipped) |
| API Gateway (Lambda proxy integration) | 6 MB (Lambda's response limit, below API Gateway's 10 MB payload limit) | 4.5 MB |

The limit applies to the bytes a response carries. A byte range is shortened
to what fits (about 704 KiB on ALB, 4.4 MiB on API Gateway), so media and
ranged downloads of a larger file work; a request for the whole file still
fails. Synth lists every build asset over the limit
(`@aws-cdk-blocks/hosting:AssetExceedsProxyLimit`). Serve large files from the
CloudFront door or the stacked door (static files come straight from S3), or
from a file bucket. The same limits bind everything else these doors carry:

- ALB: a Lambda target's request body and response are each capped at 1 MB,
  for server-rendered pages and API calls alike. The API forwarder returns text
  as UTF-8 (no base64 inflation) and times out after 30 seconds.
- API Gateway: a request body somewhat under 6 MB (Lambda's invoke payload limit,
  below API Gateway's 10 MB, binds for a Lambda behind it), a 6 MB Lambda
  response, and a 29-second integration timeout.

**ALB listener rules.** Consecutive paths bound for the same target share a
rule: up to five path values (four alongside the stacked router's header
check) and six wildcards per rule. Routes to the default target need no rule. A single pattern
with more than six wildcards (`*` or `?`) fails synth
(`UnsupportedRoutePatternError`). A load balancer allows 100 rules by default;
synth warns above that (`@aws-cdk-blocks/hosting:AlbRuleLimit`).

**ALB custom domain.** `{ kind: 'alb', certificate, features: { domain } }`
serves HTTPS (TLS 1.2+, the `TLS13_12_PQ` policy, which prefers hybrid
post-quantum key exchange with the clients that offer it) with a port 80 → 443
redirect, Route 53 alias records to the ALB when you give a hosted zone, and
the domain as the app's URL. Without `certificate`, `domain.certificate` is
used, else a DNS-validated regional certificate (needs `hostedZone` /
`hostedZoneId`). Without a hosted zone, point your DNS at the ALB (the
`AlbDnsName` output).

**ALB URL case.** Without a domain, the app's URL (`HostingUrl`) is the ALB's
DNS name, which keeps the capitals of the load balancer's generated name
(`http://my-app-Hosti-AbCd-123.us-west-2.elb.amazonaws.com`); CloudFormation
can't change the case of that value. A browser sends the host in lower case in
its `Origin` header. The backend's CORS check compares the origin
case-insensitively, and `FileBucket` writes its `corsRules` origins in lower
case, so the URL works as copied in both. `FileBucket` writes a token origin
unchanged, so pass the copied `HostingUrl` string there, not the door's `url`
token, which resolves to the DNS name with its capitals. Lower-case it yourself
anywhere else that compares origins exactly.

**Internal ALB.** `internal: true` with the default VPC places the ALB in
isolated private subnets (the VPC still has no NAT gateway). With your own VPC,
it goes in that VPC's private subnets. The API forwarder isn't VPC-attached: it
still reaches the backend at its public endpoint.

**API Gateway routes.** A raw route `/hooks/*` also serves `/hooks`. A backend
route with a wildcard inside a segment (`/files*`) has no API Gateway form and
fails synth (`UnsupportedRoutePatternError`); a route-table pattern of that
shape is served by the default integration, with a synth warning
(`@aws-cdk-blocks/hosting:RouteNotExpressible`). The Next.js image endpoint
(`/_next/image*` in the build output) is routed to the image function as
`/_next/image` and `/_next/image/{proxy+}`; the second one takes the
`/_next/image/` that Next.js requests with `trailingSlash: true`. With no edge
cache, every image request that reaches these doors runs the image function.
A REST API allows 300 resources by default (every path segment is one); synth
warns above that. Each function gets one API-scoped invoke permission, not one
per route, so adding routes doesn't fill Lambda's 20 KB resource policy.

**The server behind the HTTP API.** An HTTP API Lambda integration sends the
payload format 2.0 event and can't stream. `Hosting` from `@aws-cdk-blocks/core`
selects the HTTP API build profile for the adapter. If you run the adapter
yourself for `HostingConstruct`, import `withBuildProfile` from
`@aws-cdk-blocks/hosting/adapters` and wrap the build, for example
`withBuildProfile({ serverInvoke: 'http-api', edgeToRegional: true }, () => nextjsAdapter({ projectDir: process.cwd() }))`.
Without that profile, the default Next.js build streams and fails synth.
Core `Hosting` uses these settings:

- Next.js: OpenNext's `aws-apigw-v2` converter with the buffered `aws-lambda`
  wrapper. A hand-written `open-next.config.ts` must use the same pair.
- Nitro with no preset set, in a stack whose region is pinned to one with a
  Lambda Web Adapter layer (`LAMBDA_WEB_ADAPTER_SUPPORTED_REGIONS`, exported
  from `@aws-cdk-blocks/hosting/adapters`): the `node-server` preset, a Lambda Web
  Adapter server run buffered.
- Nitro otherwise, including a stack with no `env`: the `aws-lambda` preset,
  which the HTTP API serves while `awsLambda.streaming` is off. The CloudFront
  door serves that build too, so the same Nuxt app works behind both doors
  (for example the HTTP API for a preview stack and CloudFront for
  production).
- A route served by a compute other than the server (for example a Next.js
  `runtime: 'edge'` route built as a regional function) gets its own route to
  that function.

**No image function.** With `imageOptimization: false` on `Hosting` from
`@aws-cdk-blocks/core` (which `HostingPresets.preview` sets) no image function is
built, and the HTTP API routes the framework image endpoints (`/_next/image`,
`/_ipx/*`, `/_image`, under the basePath) to the asset proxy, which serves the
source image unoptimized. A remote source is redirected (302) to itself only
when its host is in the manifest's image allowlist
(`imageOptimization.domains`, `remotePatterns` hostnames); anything else is a
404. The proxy never fetches a remote URL.

### The `'none'` door

`'none'` publishes the build to its own public S3 website bucket, at the root.
Each deploy prunes what the build no longer ships (a removed `*.map` stops being
downloadable), and uploads in three tiers: files under
`staticAssets.immutablePaths` get `public, max-age=31536000, immutable`
(fonts included: this door doesn't upload fonts again), HTML gets
`no-cache, no-store, must-revalidate`, and everything else gets
`staticAssets.cacheControl`, else `public, max-age=0, must-revalidate`.
`staticAssets.noCachePaths` doesn't apply on this door. (The other doors'
tiers are in [Cache-Control on uploaded files](#cache-control-on-uploaded-files).) Pruning includes the previous
build's hashed assets: a tab opened before a deploy that then lazy-loads one of
its chunks gets a 404 (the website's error document) and needs a reload. The page is plain HTTP and the
API is cross-site, so an auth Building Block needs `crossDomain: true`; its
session cookie is then set by the API's own HTTPS response.

The bucket policy that makes the bucket public read needs S3 Block Public
Access to allow public bucket policies, at the account level and on the bucket
(`'none'` turns the bucket's own `BlockPublicPolicy` and `RestrictPublicBuckets`
off). New AWS accounts block public bucket policies at the account level, and
many organizations enforce it. Where it is on, the deploy fails at the bucket
policy (`AWS::S3::BucketPolicy` … `public policies are prevented by the
BlockPublicPolicy setting in S3 Block Public Access`) and rolls back. Check
with `aws s3control get-public-access-block --account-id <account>`; if your
account must keep blocking public policies, use the CloudFront door, which
serves a private bucket.

The website endpoint takes no certificate, so `'none'` always warns at synth
(`@aws-cdk-blocks/hosting:PlainHttpFrontDoor`), with or without a backend API: the
HTML and scripts travel unencrypted and can be altered in transit, even when
the API they call is HTTPS. Use `'none'` for testing or public,
non-interactive content; use the CloudFront door for HTTPS. If you chose
`'none'` deliberately, acknowledge the warning on the stack:

```ts
import { Annotations } from 'aws-cdk-lib';

Annotations.of(stack).acknowledgeWarning('@aws-cdk-blocks/hosting:PlainHttpFrontDoor');
```

### The stacked door

`{ kind: 'stacked', edge: 'cloudfront', router: 'alb' }` puts a CloudFront edge
(TLS, cache, security headers, your edge web ACL) in front of the ALB router.

- **Static routes come from S3.** The edge serves the app's static routes
  from the private assets bucket (origin access control); only the API and
  the dynamic routes (server rendering, image optimization) go to the ALB.
  The static routes include the files the framework copies from its public
  folder (`robots.txt`, favicons, downloads), so they are cached at the edge
  and skip the ALB's 1 MB response limit (within the edge's behavior budget;
  over it, single files give way first, so hashed bundles such as
  `/_astro/*` keep their S3 behavior). An Astro `public/` folder stays with
  the server when a page could render under it: a same-named page or folder
  in `src/pages`, a route an integration injects under it, or any top-level
  dynamic page such as `[...slug].astro`. Its files are then subject to the
  limit.
  The app's redirects, header rules and error pages apply at the edge to
  every response. A new build never hits the previous build's cached files,
  and the cutover waits for the build's uploads, the resolved runtime config
  included.
- **Caching.**
  - The API is never cached at the edge.
  - Server-rendered routes honor the server's `Cache-Control` and key on
    cookies.
  - Image routes honor the origin's TTLs without cookies in the key.
  - Static routes beyond the behavior budget get the router default: the
    origin's TTLs without cookies for a site without a server, the server's
    default (cookies in the key) with one.
  - An app with a server gets a CloudFront invalidation on each deploy
    (`manifest.invalidationPaths`, else `/*`), after the new build and server
    are live.
  - The router sees the public host in `x-forwarded-host`.
- **Security headers.** The edge's security headers are the CloudFront door's.
  - By default, AWS's managed `SecurityHeadersPolicy`. It adds
    `Strict-Transport-Security`, `X-Frame-Options`, `X-XSS-Protection` and
    `Referrer-Policy` only when the response has none, so a header the server
    sets itself (say `X-Frame-Options: DENY` from middleware) reaches the
    browser unchanged. It always sets `X-Content-Type-Options: nosniff` and
    sets no `Content-Security-Policy`.
  - With `features.edge.contentSecurityPolicy`, the edge gets the same custom
    policy as the CloudFront door with `contentSecurityPolicy`: that CSP and
    fixed values for the other security headers, which replace the server's.
- **Behavior budget.** A distribution allows 25 behaviors, the default
  included. Over that, the router becomes the default, API paths no static
  route can shadow are left to it first, and the rest goes through the ALB
  (`@aws-cdk-blocks/hosting:StackedEdgeBehaviorLimit`); files that then reach the
  router are checked against its 1 MB limit.
- **The ALB admits only the edge.**
  - Every listener rule requires a secret header (`x-blocks-origin-verify`)
    that the edge sends; without it the ALB answers 403. Secrets Manager
    generates the value once (a secret in the stack), and it is in no
    template.
  - An internet-facing ALB's security group admits only the CloudFront
    origin-facing managed prefix list
    (`com.amazonaws.global.cloudfront.origin-facing`). With `internal: true`,
    the edge reaches the ALB through a CloudFront VPC origin, and the
    security group admits only that VPC origin's service security group
    (`CloudFront-VPCOrigins-Service-SG`).
  - To rotate the secret, put a new value and then deploy a change that
    updates both the distribution and the listener rules (CloudFormation
    re-reads the value only for a resource it updates). The listener rules
    update within seconds and the distribution takes minutes, so expect 403s
    from the router in between; rotate in a quiet window.
  - The ALB forwards the header to a Lambda Web Adapter server and to the
    image-optimization function. Don't log or report request headers
    verbatim from them: a leaked value lets any CloudFront distribution reach
    the router, past the edge's web ACL.
- **The edge → router hop.**
  - With a router `certificate` and `features.router.domain` (the name the
    certificate covers; Route 53 alias records point it at the ALB), the edge
    connects to the router over HTTPS on port 443. A domain with a hosted
    zone and no certificate gets a DNS-validated one.
  - A certificate without a router domain fails synth
    (`StackedRouterCertificateNeedsDomainError`).
  - Without either, the hop is plain HTTP on port 80, and the router's
    `x-forwarded-proto` is `http`. With `internal: true` it stays on the AWS
    network, through a VPC origin. To an internet-facing ALB it would carry
    the origin-verify secret in cleartext: the sandbox-only options table
    under [Front doors](#front-doors) gives the production, sandbox and
    `allowPlainHttp` outcomes.
  - CloudFront keeps an idle connection to the router for up to 50 seconds. If
    you change the ALB's idle timeout (`idle_timeout.timeout_seconds`, 60
    seconds by default), keep it above 50: otherwise CloudFront can send a
    request on a connection the ALB has closed, and that request can fail.
    Synth doesn't check this.
- The stacked door's edge has no custom domain and no skew protection.

### Switching doors on a deployed app

Changing `frontDoor` on a deployed stack replaces the front door's resources;
it is not an in-place update.

- **The address changes.** The new door has a new URL (`HostingUrl`,
  `BLOCKS_PUBLIC_ORIGIN`, the CORS origin), so existing sessions (cookies are
  scoped to the old host) and bookmarks to the old address stop working.
- **CloudFront → ALB or API Gateway loses the edge cache.** Routes the
  CloudFront door served from its cache (`s-maxage`, `stale-while-revalidate`,
  Next.js ISR pages, Nuxt `swr` routes) reach the server on every request
  (see [Caching](#the-alb-and-api-gateway-doors-rules-and-limits)), so plan
  for the extra server load. `HostingPresets.preview` uses the API Gateway
  door, so a preview stack doesn't show how the CloudFront door caches.
- **CloudFront → ALB or stacked** deletes the default distribution and its
  alarms; the ALB door's (and the router's) own alarms are on unless
  `monitoring: { enabled: false }`, and its access logs are off unless you set
  them.
- **CloudFront → ALB or API Gateway** stops compressing server-rendered
  responses, including the framework's own API routes (static files are
  still gzipped by the asset proxy, and a Next.js server on Lambda behind
  `api: 'rest'` still gzips its own); see
  "Compression" in [the ALB and API Gateway doors](#the-alb-and-api-gateway-doors-rules-and-limits).
- **A custom domain moving between doors** (for example the CloudFront door's
  `domain` to an API Gateway or ALB door) creates Route 53 records of the same
  name under new logical IDs, which collides with the old ones while both
  exist. Remove the domain from the old door in one deploy, then add it to the
  new door.

### Bring your own front door

A door is one function, typed by `defineFrontDoor` from
`@aws-cdk-blocks/hosting/constructs` and passed as
`frontDoor: { kind: 'custom', door }`.
[CUSTOM-FRONT-DOOR.md](./CUSTOM-FRONT-DOOR.md) shows a complete CloudFront
door and its limits, and covers what the door receives (`DoorInput`) and
returns, the `cf.*` helpers, testing a door with `assertDoorConformance`, and
a door that stacks CloudFront over its own ALB.

What AWS CDK Blocks checks for a bring-your-own door:

- A missing or empty `url` fails synth with `MissingFrontDoorUrlError`.
- An `http://` `url` with an API is a plain-HTTP door: see
  [Running a plain-HTTP door in production](#running-a-plain-http-door-in-production).
- Routing, from what the `cf.*` helpers recorded. A failed check throws
  `UnsupportedFrontDoorError`, whose message lists the unmet rules:
  - `ServeStaticAsset`: nothing reaches the static assets.
  - `ProxySameOriginApi`: the app has an API and none of `origins.api.paths`
    were wired, or the door wired `/aws-blocks/*` but not `/cdk-blocks/*`.
- The same check warns:
  - `@aws-cdk-blocks/hosting:FrontDoorApiPathUnwired`: some API paths (for
    example a raw route) were left unwired.
  - `@aws-cdk-blocks/hosting:FrontDoorRuleUnwired`: the app has redirects,
    per-pattern headers or error pages and the door wired none of them
    (`cf.redirects`, `cf.headers`, `cf.errorPages`).
  - `@aws-cdk-blocks/hosting:FrontDoorBehaviorLimit`: `cf.behaviors` and
    `cf.apiBehaviors` handed out more than the 24 behaviors a distribution
    allows besides its default.
- A door that wires with raw CDK declares its origins and rules with
  `cf.recordWired(...)`, or turns the check off with
  `frontDoor: { kind: 'custom', door, wiringCheck: false }`.
- Features are not checked. If a door ignores `features.waf`, the app deploys
  without a WAF.
- A door that invokes the server without streaming declares
  `serverResponse: 'buffered'`, and AWS CDK Blocks builds the server to answer
  with a complete response. The default is `'streaming'`.

## Next.js: the OpenNext version

The Next.js adapter builds with [OpenNext](https://opennext.js.org/aws)
(`@opennextjs/aws`). Declare it in your app so you control its version and the
build doesn't download it:

```bash
npm install --save-dev @opennextjs/aws@~4.1.14
```

- The adapter is verified against `@opennextjs/aws` `>=3.10.0 <3.11.0 || >=4.0.0 <4.2.0`.
  Outside that range the build warns and continues.
- If the app doesn't declare OpenNext, the adapter builds with
  `@opennextjs/aws@4.1.14` and prints a warning.
- OpenNext declares the Next.js versions it supports as a `next` peer range
  (4.1.14: `>=15.5.28 <16 || >=16.4.1`). When your `next` version is outside
  it, synth prints the warning `@aws-cdk-blocks/hosting:NextVersionUnsupported`.
  Upgrade `next` within its major version to one that range accepts.
- Next.js 16.5 is inside that range but doesn't build before OpenNext 4.2.2,
  which the adapter isn't verified against yet. Stay on Next.js 16.4
  (`npm install next@~16.4.3`).
- If the OpenNext build fails with an unsupported `next` version, the error
  names it as the likely cause.

### Edge routes (`runtime = 'edge'`)

A route with `runtime = 'edge'` is built as Lambda@Edge, which needs the
stack's region at synth time. Set `env` on the stack that holds `Hosting`:

```ts
const blocksStack = await BlocksStack.create(app, stackName, {
	env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
	// …
});
```

- Without `env`, synth fails with `EdgeComputeRequiresRegionError`.
- Outside `us-east-1`, an Edge route adds a separate `us-east-1` support stack
  for the Lambda@Edge function, so bootstrap `us-east-1` too
  (`npx cdk bootstrap aws://<account>/us-east-1`).
- The support stack's name comes from CDK: `edge-lambda-stack-<hash>`, where
  the hash is derived from the app stack's construct path, so the name says
  nothing about the app it belongs to. To give it one, set `edgeStackId` on
  `HostingConstruct`. `Hosting` from `@aws-cdk-blocks/core` names it
  `<id>-edge` when the backend has `defaults.appIdentity` (see the core
  README's "Running many apps in one AWS account").
- To find the support stack, list the app's stacks from the app directory
  (`NODE_OPTIONS="--conditions=cdk" npx cdk ls`): it's the `us-east-1` stack
  whose id starts with `edge-lambda-stack-` (or your `edgeStackId`). The app
  stack depends on it, so it is deployed first and deleted last.
- `npm run sandbox:destroy` deletes every stack the sandbox deploys, the
  `us-east-1` support stack included.
- `npm run destroy` passes no stack selection, so the CDK CLI refuses to
  destroy an app with more than one top-level stack. Delete the app stack
  first, then the support stack, by name, with
  `NODE_OPTIONS="--conditions=cdk" npx cdk destroy <stack>` or in the
  CloudFormation console (`us-east-1`). Lambda@Edge keeps replicas of
  the function for a while after the distribution is deleted, and the
  function can't be deleted until CloudFront removes them (this can take a
  few hours), so if the support stack fails to delete, retry later.
- A deploy that changes a Lambda@Edge function (middleware or an Edge route)
  publishes a new function version and keeps the previous one. CloudFront
  removes the old version's replicas only hours after the distribution stops
  using it, and Lambda can't delete a version until then, so Hosting retains
  replaced versions instead of having the deploy wait on a delete that fails.
  A retained version doesn't run and has no invocation charge, but its code
  still counts toward the
  [Lambda code storage quota](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html#compute-and-storage)
  of `us-east-1`, which every function in that account and Region shares.
  Each `next build` changes the edge bundle, so every deploy adds a version;
  left unpruned, they can fill the quota and stop any function in the Region
  from publishing new code. Prune versions the distribution no longer uses.
  CloudFormation no longer tracks a retained version, so deleting one doesn't
  affect the stack. Work from the distribution, not from function names or
  version numbers: its cache behaviors name the exact function and version
  each Lambda@Edge association runs, and an app can have several edge
  functions (middleware plus one per Edge route). The highest version number
  isn't necessarily the live one either: a deploy that fails and rolls back
  leaves the version it published behind while CloudFront keeps running the
  previous one.

  1. Find the distribution ID in the app's own stack, in the Region you
     deploy the app to (the distribution is always there, even when the edge
     functions live in a `us-east-1` support stack). If this lists more than
     one ID, pick the one whose domain name (`Distribution.DomainName`) or
     alias (`Distribution.DistributionConfig.Aliases.Items`) from
     `aws cloudfront get-distribution --id <distribution-id>` matches the
     site URL in the stack output whose key contains `DistributionUrl`.
  2. Check that the distribution's status is `Deployed`. While it's
     `InProgress`, edge locations can still run versions its configuration no
     longer lists, so wait and check again.
  3. Read the Lambda@Edge version ARNs from the default cache behavior and
     every other cache behavior. Each has the form
     `arn:aws:lambda:us-east-1:<account>:function:<function-name>:<version>`
     (the same ARN can appear on several behaviors). These versions are live:
     keep them. The function names in these ARNs are the only functions to
     prune.
  4. For each of those functions, list its versions, and delete each numbered
     version that step 3 didn't return. Skip `$LATEST`, which isn't a
     published version. Always pass `--qualifier`: without it,
     `delete-function` deletes the whole function and every version,
     including the live one.

  ```sh
  # 1. The distribution ID (app stack, app Region)
  aws cloudformation list-stack-resources --region <app-region> \
  	--stack-name <app-stack-name> \
  	--query "StackResourceSummaries[?ResourceType=='AWS::CloudFront::Distribution'].PhysicalResourceId"
  # 2. Must print Deployed
  aws cloudfront get-distribution --id <distribution-id> \
  	--query 'Distribution.Status' --output text
  # 3. The live version ARNs: keep these
  aws cloudfront get-distribution-config --id <distribution-id> \
  	--query '[DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.Items[].LambdaFunctionARN, DistributionConfig.CacheBehaviors.Items[].LambdaFunctionAssociations.Items[].LambdaFunctionARN][]'
  # 4. Every version of one of those functions, then delete an unused one
  aws lambda list-versions-by-function --region us-east-1 \
  	--function-name <function-name> \
  	--query 'Versions[].[Version,LastModified,CodeSize]' --output table
  aws lambda delete-function --region us-east-1 \
  	--function-name <function-name> --qualifier <unused-version>
  ```

  A version can only be deleted once CloudFront has removed its replicas:
  until then Lambda rejects the delete, so wait a few hours after the deploy
  that replaced it and try again. That rejection also protects a version that
  another distribution still uses.

## Astro: the server adapter

A server-rendered Astro app runs on
[`@astrojs/node`](https://docs.astro.build/en/guides/integrations-guide/node/)
in `standalone` mode: the server function starts `dist/server/entry.mjs` as an
HTTP server. Only the build output (`dist/`) is uploaded for that function,
without the app's `node_modules`, so the Astro adapter makes the build bundle
the app's dependencies into the server output. What it does depends on the
`adapter` field of your `astro.config`:

- **No `adapter`**, with `output: 'server'`: the build installs an
  `@astrojs/node` release that fits your installed Astro version, saves it to
  your `package.json`, and builds with it in `standalone` mode. Commit that
  change and the lockfile. In a pnpm workspace whose lockfile is not in the
  app's directory, the build installs with npm, and the next
  `pnpm install --frozen-lockfile` fails. There, add an `@astrojs/node` release
  that fits your Astro to the app with `pnpm add` before the first deploy.

  Use the newest release of your Astro major, and update `@astrojs/node`
  together with Astro: some older versions fail to build. Synth stops with
  `AstroBridgeInstallError` and the command that updates both packages when the
  `@astrojs/node` releases that support your Astro lack security fixes that a
  newer version of the same Astro major brings: on Astro 6.0.0 to 6.0.6, on
  Astro 7.0.0 to 7.2.2, and on Astro 5 before 5.17.3 when the package manager
  refuses `@astrojs/node` 9.5.4 or later. In other cases the build installs the
  newest release that runs, and prints a warning with an update command when it
  isn't the newest one or a security advisory covers it. That is always so on
  Astro 4, 5 and 6, which have no `@astrojs/node` release without a known
  advisory. If the registry lookup fails, the build prints a warning and can
  install an older release.

  An `@astrojs/node` that is already installed is kept. If it is made for
  another Astro major, for example after an Astro upgrade, the build prints a
  warning with the command that installs a matching release. Synth fails with
  `AstroNodeVersionError` and an update command when the installed pair builds
  but its server crashes at start, whether Hosting or you configured the
  adapter: `@astrojs/node` 11.1.3 or later on Astro 7.0.0 to 7.2.2, and
  `@astrojs/node` 10.0.x on Astro 6 from 6.3.0 on. You can get the second pair
  when you update Astro 6 and keep the version that Hosting saved.
- **`adapter: node({ mode: 'standalone' })`**: your adapter and the rest of
  your config are used as written, and the build also sets Vite's
  `ssr.noExternal: true`. This applies to the build that `Hosting` runs only,
  so `astro dev` and your own `astro build` behave as before. It also covers a config
  without `output: 'server'` whose pages opt out of prerendering
  (`export const prerender = false`). A `dist/` you built yourself with
  `astro build` and deploy with `BLOCKS_SKIP_FRONTEND_BUILD=1` isn't bundled,
  so let `Hosting` build before such a deploy. `mode: 'middleware'` fails
  synth with `AstroNodeMiddlewareModeError`: in that mode
  `dist/server/entry.mjs` exports a request handler and starts no server, so
  use `mode: 'standalone'`.
- **Any other adapter**: the app is built from its config as written, and
  nothing is bundled for you. With `output: 'server'`, a build that doesn't
  emit `dist/server/entry.mjs` fails synth with `AstroBuildOutputMissingError`.

In the first two cases, the build passes a build-only config to Astro with
`--config <file>`. With a `build` script in your `package.json`, it runs
`npm run build -- --config <file>`, so that script must end with
`astro build`. With no `build` script, it runs
`npx astro build --config <file>`. If
the build doesn't use that config (for example, a `build` script that runs
another command after `astro build`), synth fails with
`AstroBuildConfigNotAppliedError` instead of deploying a server that can't
start. An app that configures `@astrojs/node` and sets
`vite.ssr.noExternal: true` itself is exempt, because its own build bundles
the dependencies.

Two kinds of packages stay out of the bundle:

- `sharp`, the native module behind Astro's default image service, is installed
  for the function's platform into `dist/server/node_modules` after the build.
- A package you list in `vite.ssr.external` stays an import, because Vite gives
  that list priority over `ssr.noExternal: true`. It isn't uploaded, so a
  server that imports it at start exits with `ERR_MODULE_NOT_FOUND` and every
  request fails. Don't list a package the server needs at runtime there.

A package that can't be bundled, for example one that reads files next to its
own code through `__dirname`, fails the build with `AstroBuildError`, often
while Astro prerenders a page. If only prerendered pages use it, list it in
`vite.ssr.external`: prerendering runs during the build, where `node_modules`
is installed.

## SvelteKit: the supported version

The SvelteKit adapter supports **SvelteKit 2 only**: `@sveltejs/kit`
`>=2.0.0 <3.0.0`, built with `@sveltejs/adapter-node` 5, with the SvelteKit
config in `svelte.config.js`.

- SvelteKit 3, which `npx sv create` scaffolds today, is not supported yet.
  Synth refuses it with `UnsupportedSvelteKitVersionError` before it runs the
  app's build. Support is tracked in
  [#984](https://github.com/aws/cdk-blocks/issues/984).
- To deploy a project scaffolded with SvelteKit 3, pin the SvelteKit 2
  toolchain and move the SvelteKit config back to `svelte.config.js`:

  ```bash
  npm install -D @sveltejs/kit@^2 @sveltejs/adapter-node@^5 @sveltejs/vite-plugin-svelte@^5 vite@^6
  ```

## SvelteKit: the server's dependencies

The SvelteKit adapter runs `@sveltejs/adapter-node`'s server, and the server
function ships `build/` without your app's `node_modules`. adapter-node leaves
each package in your `dependencies` (for example `aws-cdk-blocks`, whose
`/server` entry a `+page.server.ts` imports) as an import that it expects to
find in `node_modules` at runtime. So the deploy builds the server with its
dependencies bundled:

- The build runs with a Node.js preload (`NODE_OPTIONS=--import=…`) that hands
  `vite build` a config in a temporary directory: it loads the config that Vite
  itself would load (the file your build command names with `--config`, else
  the first of `vite.config.{js,mjs,ts,cjs,mts,cts}` in the root that the
  command names, else in the working directory), in the same ESM or CommonJS
  format, and adds one build-only Vite plugin, which sets
  `ssr.noExternal: true`. When the command leaves the config unclear (for
  example `--config` given twice, or an option the preload doesn't know), the
  build runs unchanged and says so. Nothing in your project is written or
  renamed, so builds that overlap are safe and a `cdk watch` sees no change.
  Your own adapter-node setup and the adapter's transparent build are treated
  the same.
- After the build, synth resolves every module the server in `build/` loads,
  the way Node.js does from the importing file's place in `build/` (where the
  deployed ZIP stores it, also for a symlinked file) and only inside `build/`
  (`exports`, `imports`, `main`, the CommonJS file lookup, and the target file
  has to exist; a symlink or relative path that leads outside `build/` counts
  as missing, and scripts reached only through such a symlink aren't checked),
  and also checks the files those resolve to. An `import` or `require()` of an
  `@aws-sdk/*` package that the Lambda Node.js runtime ships passes, as the
  runtime puts its copy on `NODE_PATH` and its Node.js reads `NODE_PATH` for
  ESM too; an `@aws-sdk/*` package the runtime doesn't ship (for example
  `@aws-sdk/client-lambda-web`) needs a copy in `build/`. The check fails with
  `SvelteKitUnbundledDependencyError`, naming each missing module with the file
  that imports it, for example a package you list in `ssr.external`. Remove it
  from `ssr.external`, or, for a build whose config the preload couldn't tell,
  set `ssr: { noExternal: true }` yourself. A dynamic `import()` or `require()`
  that the code handles failing (a `require()` in a `try` with a `catch`, or an
  `import()` awaited there or given a `.catch()`) is optional and doesn't fail
  synth, and neither does a missing dependency of a file that only optional
  loads reach, as the load then fails into the code's fallback.
- `npm run destroy` skips this check, so a build left from before can't block
  deleting the stack.

## SSR compute: Lambda or Lambda Web Functions

By default the SSR server runs on a Lambda function behind an API Gateway REST
API (`compute.type: 'lambda'`). HTTP-server frameworks run inside it via the
Lambda Web Adapter. Set `compute.type: 'web-function'` to run it on
[AWS Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html)
instead. The framework's own Node.js server then runs directly on Lambda, and
CloudFront reaches it through origin access control (OAC):

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  compute: {
    type: 'web-function',
    timeout: Duration.seconds(60),
    webFunction: { maxEnvironments: 20 }, // optional tuning
  },
});
```

| | `'lambda'` (default) | `'web-function'` |
|---|---|---|
| Path | CloudFront → API Gateway → Lambda (+ Lambda Web Adapter) | CloudFront → Web Function endpoint |
| Requests per environment | 1 | many (dynamic, up to `webFunction.maxConcurrencyPerEnvironment`, 1–128, default 64) |
| Billing | duration × memory | active CPU + memory over the environment lifetime |
| Origin auth | shared-secret header checked by API Gateway | IAM: OAC-signed, endpoint grants only this distribution |
| Warm capacity | `provisionedConcurrency` / `warmup` | automatic headroom (scales to zero when idle) |
| Regions | all | us-east-1, us-east-2, us-west-2, ap-northeast-1, eu-west-1 |
| Runtime | Node.js 18–24, x86_64 | Node.js 24, Arm64, 2 GB per environment |

**Requirements.**
- An HTTP-server build. With `Hosting` from `@aws-cdk-blocks/core` every built-in
  framework works unchanged, because the adapters switch their output when
  Web Functions are selected:
  - Astro (`@astrojs/node` standalone) and SvelteKit (`adapter-node`)
    already emit an HTTP server.
  - Nuxt/Nitro builds with the `node-server` preset instead of `aws-lambda`.
  - Next.js builds with OpenNext's `node` wrapper/converter as a container
    origin. A user `open-next.config.ts` must then set `wrapper: 'node'`,
    `converter: 'node'` and `generateDockerfile: true`.
- If you run an adapter yourself in front of `HostingConstruct`, wrap the run in
  `withComputeTarget('web-function', …)` from `@aws-cdk-blocks/hosting/adapters` to
  get the same output.
- An event-handler build (an OpenNext `aws-lambda` wrapper or a Nitro
  `aws-lambda` preset) fails synth with `WebFunctionUnsupportedComputeError`.
- Synth also fails with `WebFunctionUnsupportedRegionError` outside the
  supported Regions. If Web Functions have since launched in your Region,
  bypass the check with `skipRegionValidation: true`.

**What changes.**
- `memorySize`, `reservedConcurrency`, `provisionedConcurrency` and `warmup`
  apply to Lambda only: they are ignored with a synth warning. Use
  `webFunction.maxEnvironments` and `webFunction.rateLimit` to cap scale.
- No default SSR CloudWatch alarms are created for a Web Function.
- Only the SSR server moves. Image optimization, ISR revalidation,
  middleware and edge routes stay on Lambda.
- Native modules must be Arm64. Astro's bundled `sharp` is installed for
  Arm64 automatically. Synth warns when the bundle contains x86-64 `.node`
  binaries; a server that crashes on start still deploys.
- The SSR server is exposed as `HostingConstruct.computeWebFunctions`, not in
  `computeFunctions`. Grant it access to AWS resources through its
  `grantPrincipal`.
- Each deploy writes `web-function/<fn>/code.zip` to a versioned S3 bucket.
  The revision pins that object version; superseded zips expire after 30 days.
  A content-derived logical ID lets CloudFormation create the new revision
  and switch the endpoint without a replacement update, which sandbox Express
  Mode rejects when rollback is disabled.
- An entry shim sets `HOST` and `PORT` from `AWS_LAMBDA_HTTP_ENDPOINT` before
  importing the server. A custom resource grants the distribution
  `lambda:InvokeWebFunctionEndpoint` because CloudFormation has no resource
  type for the Web Function's resource policy.
- Each Web Function stack creates one response headers policy, which counts
  against the account's response headers policy quota (20 by default). It has
  the settings of AWS's managed `SecurityHeadersPolicy` and removes the
  `lambda-web-logstream` response header, which names the internal log stream
  and revision. To share one policy across stacks, create it once with
  `removeHeaders` and pass it as `frontDoor.features.responseHeadersPolicy`
  in each stack:

    ```ts
    // once, e.g. in a shared-infra stack
    new ResponseHeadersPolicy(shared, 'WebFunctionHeaders', {
      securityHeadersBehavior: { /* … */ },
      removeHeaders: ['lambda-web-logstream'],
    });
    // in each hosting stack
    frontDoor: {
      features: { responseHeadersPolicy: ResponseHeadersPolicy.fromResponseHeadersPolicyId(this, 'Headers', policyId) },
    }
    ```

    Synth reminds you to include the removal in a policy of your own, because
    Hosting can't inspect or extend it.

### Reserved concurrency

No hosting Lambda reserves concurrency by default. Each one scales up to the
account's unreserved concurrency pool. To cap a function, opt in per function:

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  compute: {
    reservedConcurrency: 50,                       // every SSR compute function
    imageOptimization: { reservedConcurrency: 10 }, // the image-optimization Lambda
    revalidation: { reservedConcurrency: 2 },       // the ISR revalidation worker
  },
});
```

The same `compute` options apply to `Hosting` from `@aws-cdk-blocks/core`.

A reservation is a trade-off, so set it only once you know your traffic:

- **It caps the function.** Requests beyond the reservation are throttled.
  The SSR and image-optimization Lambdas then return errors (429 or 5xx)
  through the front door. For the revalidation worker, Hosting also sets the
  SQS event source's maximum concurrency to the reservation (SQS accepts 2 to
  1000), so messages beyond it wait in the queue instead of being throttled.
  With a reservation of 0 or 1 the event source isn't capped: throttled
  messages go back to the queue and land in its dead-letter queue after 3
  receives, which trips the `RevalidationDlqDepth` alarm, and those pages stay
  stale until they're revalidated again.
- **It takes from the account pool.** The reserved executions are removed from
  the concurrency that every other function in the account and Region shares,
  even while this function is idle.
- **Fresh accounts can't reserve.** A new account's concurrency limit can be as
  low as 10. Lambda keeps at least 100 executions unreserved, so any
  reservation there fails the deploy with a 400. Request a quota increase first.

Reservations aren't applied to:

- **Lambda@Edge functions** (middleware and Next.js `runtime = 'edge'` routes).
  Hosting doesn't reserve concurrency for them. CloudFront runs them as
  replicas in the Regions it serves from, and each replica draws on that
  Region's account concurrency.
- **Web Functions** (`compute.type: 'web-function'`). Only the top-level
  `reservedConcurrency` is ignored, with a synth warning; cap scale with
  `webFunction.maxEnvironments`. Only the SSR server moves to a Web Function,
  so `imageOptimization.reservedConcurrency` and
  `revalidation.reservedConcurrency` still apply to those Lambdas.
- **Helper functions**: the asset and API proxies of the ALB and API Gateway
  doors, and deploy-time custom resources. They aren't app compute.

### The server origin's REST API (`compute.type: 'lambda'`)

CloudFront reaches the SSR Lambda through a regional API Gateway REST API, and
keeps an idle connection to it for up to 60 seconds. Its `execute-api` URL is
public, so the API is locked to the distribution. A Nuxt IPX image optimizer
gets a REST API of its own with either compute type, so with `compute.type:
'web-function'` everything below, including the `serverOrigin` settings,
applies to that image REST API.

The REST API invokes the server the way it was built:

| Server build | Integration | Response |
|---|---|---|
| Streaming: Next.js through OpenNext, Nitro's `aws-lambda` preset with `nitro.awsLambda.streaming: true`, any Lambda Web Adapter server | Response streaming (`ResponseTransferMode: STREAM`) | Sent as the page renders |
| Buffered: Nitro's `aws-lambda` preset with `awsLambda.streaming` off (Nitro's default) | Lambda proxy, which reads the `{ statusCode, headers, body }` object the handler returns | Sent whole once the handler returns; Lambda limits it to 6 MB |

- **Origin-verify secret.** CloudFront adds a secret as the `Referer` origin
  custom header (a viewer's own `Referer` is replaced), and the REST API's
  resource policy denies any request without it.
  - Secrets Manager generates the secret once per stack. The policy and the
    CloudFront origin read it through a CloudFormation
    `{{resolve:secretsmanager:…}}` dynamic reference, so it is in no template
    or source.
  - Anyone who can read the distribution's config
    (`cloudfront:GetDistributionConfig`), the API's policy (`apigateway:GET`)
    or the Secrets Manager secret can read it.
  - Your SSR app receives it as the request's `Referer` header. Don't log
    that header (for example with a `combined`-format request logger) or
    redirect back to it.
- **A separate image origin.** A Nuxt IPX image optimizer (`imageOptimization.baseURL`)
  gets its own REST API with its own secret, so neither value reaches the other
  Lambda.
- **New server code goes live after the route table.** The REST API invokes
  the server's `live` alias, which points at a published version of the
  function. A deploy updates the function first, but the alias moves to the
  new version only after the deploy has written the router's route table
  (the `RouteStoreKeys` custom resource) for the new build, so the previous
  build's HTML keeps being served while the new build's assets upload and the
  distribution updates. The replaced version is deleted when the deploy
  finishes.
  - The alias is the one `provisionedConcurrency` uses, so turning that on or
    off keeps the same alias. `compute.warmup` invokes the alias too, so it
    warms the environments that serve requests.
  - The alias moves seconds after the route table is written, but CloudFront
    takes from seconds to about half a minute to copy the table to every edge
    location. An edge that doesn't have it yet resolves the new HTML's hashed
    assets against the previous build, and they 404 there until it does.
    Reload a page that didn't hydrate during a deploy.
  - Between the route-table write and the alias update, the previous build's
    HTML names assets the router already resolves against the new build. With
    skew protection, a page already loaded keeps loading the previous build's
    files.
  - A deploy that fails after the alias moved rolls back in reverse order:
    the alias returns to the previous version, then the route table to the
    previous build.
  - The first deploy that adds the alias still serves the new build's HTML
    before the route table moves, as earlier releases did; later deploys
    don't. The REST API keeps its permission to invoke the function itself:
    a stage update takes a minute or more to reach every API Gateway host,
    and the hosts still on the previous deployment invoke the function, not
    the alias.
  - A server function you pass in yourself (an imported `IFunction`) can't
    publish a version, so the REST API invokes it unqualified and its code
    goes live as soon as CloudFormation updates it.
  - With `compute.type: 'web-function'`, the ALB, API Gateway and stacked
    doors, and a bring-your-own door, the server's new code still goes live
    when CloudFormation updates it, which can be before the new build's
    assets are served. A page loaded in that window can get 404s for its
    scripts and not hydrate until it is reloaded after the deploy.
- **A web ACL on the stage.** With an AWS CDK Blocks-managed web ACL on the
  distribution (`waf: { enabled: true }`), each server-origin stage also gets
  a REGIONAL web ACL.
  - It has the same rules: the AWS managed common and known-bad-inputs rule
    groups, and the per-IP rate limit at the same `rateLimit`.
  - Requests from CloudFront carry an `x-blocks-front-door` marker (the
    stack's id), with or without a web ACL, which exempts them from the
    stage's rate rule.
  - It logs the requests a rule blocked or counted to a CloudWatch log group
    named `aws-waf-logs-…`, with the `Referer`, `Cookie` and `Authorization`
    headers redacted. It keeps no sampled requests, which AWS WAF doesn't
    redact.
  - Cost: each web ACL has a monthly charge, a charge per request it
    evaluates (every uncached SSR request is evaluated by two web ACLs), and
    the CloudWatch Logs ingestion of the requests it blocks or counts.
  - A `waf.webAclArn` of your own adds nothing to the stage.
- **Access logs (opt-in).** `serverOrigin: { accessLogging: true }` writes JSON
  access logs (`AccessLogFormat.jsonWithStandardFields()`) from each stage to a
  CloudWatch log group. REST API access logging needs the account-level API
  Gateway CloudWatch Logs role (`AWS::ApiGateway::Account`), which this then
  creates once per stack (the same resource `@aws-cdk-blocks/core`'s
  `defaults.accessLogging` uses). That setting is one per account and region:
  deploying points it at this stack's role, replacing any role set before, and
  a second stack that also creates it repoints it. The role is retained when the
  stack is deleted, so the setting never names a deleted role and other APIs in
  the region keep logging; delete a retained role yourself once no region's
  `aws apigateway get-account` names it. CloudFormation applies the deployed
  template's deletion policy, so on a stack deployed before the role was
  retained, deploy once with access logging still on before you destroy the
  stack or turn logging off; `RemovalPolicies.of(stack).destroy()` sets the role
  back to delete. The retained role keeps `defaults.permissionsBoundary`, so a
  boundary policy created in the same stack must be retained too (see the core
  README, "Cap every role"). Turn it on in one stack per account and
  region, or manage that role yourself.

```ts
frontDoor: {
  features: {
    waf: { enabled: true, rateLimit: 2000 }, // also on the server origin's stage
    serverOrigin: {
      accessLogging: true,
      logRetention: RetentionDays.THREE_MONTHS, // default: one month (access and web ACL logs)
    },
  },
}
```

| `serverOrigin` option | Default | Description |
|---|---|---|
| `accessLogging` | `false` | JSON access logs from each stage to CloudWatch Logs. |
| `logRetention` | `RetentionDays.ONE_MONTH` | Retention of the access logs and of the stage's web ACL logs. |
| `verifySecretRotation` | `0` | A non-negative integer. A new number rotates the origin-verify secrets. |
| `acceptLegacyVerifyHeader` | `false` | For one deploy of an upgrade (below). |

**Rotating the secret.** Bump `serverOrigin.verifySecretRotation` (`1`, `2`, …)
and deploy: Secrets Manager generates new values, and the REST API policies and
the CloudFront origins update in the same deploy. The REST API policy applies
within seconds and the distribution takes minutes, so the server origin
answers 403 in between; rotate in a quiet window.

**`acceptLegacyVerifyHeader`.** A stack whose header value is still derived
from the stack name and construct path has the same window of 403s on the
deploy that moves it to the random secret. To avoid it, deploy once with
`serverOrigin: { acceptLegacyVerifyHeader: true }`, and then deploy again
without it. While it is set:

- the SSR REST API's policy accepts both values;
- anyone who can derive the earlier value can reach the server origin directly;
- with a Nuxt IPX optimizer, the SSR REST API keeps the image routes for the
  edges still sending image requests there;
- the SSR REST API's stage gets no web ACL, because edges on the previous
  config don't send the `x-blocks-front-door` marker and would hit the per-IP
  rate limit. The next deploy attaches it;
- synth warns (`@aws-cdk-blocks/hosting:AcceptLegacyVerifyHeader`).

### Header hygiene

Hosting removes response headers that name internal resources, and keeps the
request ids that the services in front of the server add. A request id names
one request, so AWS Support can trace it; it grants no access.

| Header | Added by | Door | Hosting |
|---|---|---|---|
| `lambda-web-logstream` (the log stream and revision) | Lambda Web Functions | CloudFront | Removed by the response headers policy Hosting creates (see [SSR compute](#ssr-compute-lambda-or-lambda-web-functions)) |
| `lambda-web-request-id` | Lambda Web Functions | CloudFront | Kept |
| `x-amzn-requestid`, `x-amz-apigw-id` | API Gateway REST API: the server origin (`compute.type: 'lambda'`), or the `apiGateway` door with `api: 'rest'` | CloudFront, `apiGateway` | Kept |
| `apigw-requestid` | API Gateway HTTP API | `apiGateway` (`api: 'http'`) | Kept |

An app that doesn't want the request ids in its responses can remove them on
the CloudFront door with a response headers policy of its own, passed as
`frontDoor.features.responseHeadersPolicy`. Your policy replaces the one
Hosting picks, so give it the security headers you want, and with Web
Functions keep `lambda-web-logstream` in `removeHeaders`:

```ts
import { Duration } from 'aws-cdk-lib';
import { HeadersFrameOption, HeadersReferrerPolicy, ResponseHeadersPolicy } from 'aws-cdk-lib/aws-cloudfront';

const headers = new ResponseHeadersPolicy(stack, 'Headers', {
	securityHeadersBehavior: {
		strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override: false },
		contentTypeOptions: { override: true },
		frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: false },
		xssProtection: { protection: true, modeBlock: true, override: false },
		referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: false },
	},
	removeHeaders: ['x-amz-apigw-id', 'lambda-web-request-id', 'lambda-web-logstream'],
});
// frontDoor: { features: { responseHeadersPolicy: headers } }
```

- CloudFront can't remove `x-amzn-requestid`: it is on CloudFront's list of
  headers a response headers policy can't remove, and a policy that lists it
  fails to deploy.
- The `apiGateway` door has no response headers policy, so its request ids
  stay.

## Build retention & rollback

Each deploy uploads its assets under an immutable `builds/<buildId>/` prefix.
A build that a later deploy replaced is kept for `storage.buildRetentionDays`
(default 30) so you can roll back, then expired by an S3 lifecycle rule.

- The build being served is never expired.
- `storage.buildRetentionDays` must be at least `skewProtection.maxAge`
  (converted to days), or synth throws `InvalidSkewProtectionMaxAgeError`: a
  skew cookie must not outlive the build it pins to.
- `storage.deployIntervalDays` is an advisory hint: when it is ≥
  `buildRetentionDays`, synth warns that superseded builds may expire before
  your next deploy.
- The lifecycle rule expires only builds tagged
  `aws-blocks:build-state=superseded`, which a deploy's cutover sets. Builds
  uploaded before hosting tagged builds, or left by an aborted or rolled-back
  deploy, stay untagged and must be removed manually.

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  storage: {
    buildRetentionDays: 90,   // keep 90 days of rollback targets
    deployIntervalDays: 30,   // advisory only
  },
});
```

### When a deploy fails or the stack is deleted

CloudFormation deletes a bucket only when it is empty, so the stack empties the
private bucket itself, every object version included, with the
`Custom::S3AutoDeleteObjects` resource that `autoDeleteObjects` adds.

In aws-cdk-lib that resource waits for the bucket policy, which carries its
permissions. On this bucket the policy names the CloudFront distribution, so
the resource would be created only after the distribution, minutes after the
build was uploaded, and a first deploy that failed in between could not roll
back: `ROLLBACK_FAILED` with "The bucket you tried to delete is not empty".
`HostingConstruct` therefore gives the auto-delete function's role a policy of
its own, `HostingBucketAutoDeleteAccess` (read the bucket's tags, list its
object versions, delete them), and makes the resource wait for that policy
instead. The resource then needs only the bucket, and every upload waits for
it. When a first deploy fails after the upload, the rollback empties the bucket
and deletes it.

A deploy can also fail while the upload is still running, and that upload goes
on writing. On the CloudFront door CloudFormation deletes the upload function
and its role first, which takes about 20 seconds, and empties the bucket after
that, so an upload that ends within that time leaves nothing behind. One that
runs much longer can still write after the bucket was emptied, and so can any
running upload on the other doors, where the bucket is emptied at once (the
wait would delay their first deploy). The rollback then ends in
`ROLLBACK_FAILED` with "The bucket you tried to delete is not empty".

With `storage.retainOnDelete: true` the stack has no such resource. The bucket
and its objects are kept when the stack is deleted, and when a first deploy
fails.

A stack in `ROLLBACK_FAILED` or `DELETE_FAILED` for that reason, also one that
an earlier version left, can only be deleted: empty the bucket, all versions
included, then delete the stack.

### Cache-Control on uploaded files

On the CloudFront, ALB and API Gateway doors, each file uploaded from the
static directory to the private bucket gets one of these `Cache-Control`
values (the `'none'` door uses its own tiers, see
[The `'none'` door](#the-none-door)):

| Files | `Cache-Control` |
|---|---|
| Hashed assets (`staticAssets.immutablePaths`) | `public, max-age=31536000, immutable` |
| HTML (`*.html`, prerendered pages included) | `max-age=0, must-revalidate` |
| `staticAssets.noCachePaths` | `no-cache, no-store, must-revalidate` |
| Fonts (`.woff2`, `.woff`, `.ttf`, `.otf`, `.eot`), hashed ones included | `staticAssets.cacheControl`, else `public, s-maxage=31536000, max-age=0, must-revalidate` |
| Everything else | `staticAssets.cacheControl`, else `public, s-maxage=31536000, max-age=0, must-revalidate` |

Fonts are uploaded again with an explicit `Content-Type`, after the other
files, so a hashed font under `immutablePaths` (for example Next.js
`_next/static/media/*.woff2`) gets the mutable value, not `immutable`:
CloudFront still caches it, for up to a year on a static-only site and up to
one day on an app with a server, and the browser revalidates it. The error
pages the construct uploads itself (`errorPages.notFound`,
`errorPages.serverError` and the default 404 page) carry no `Cache-Control`.

HTML is revalidated on every request, and because it carries no `no-store`,
the CloudFront door keeps a copy at the edge and answers a repeat visit's
`If-None-Match` with `304 Not Modified`. The first request after a deploy
still gets the new build's HTML: every HTML request resolves to the current
build's `builds/<buildId>/` key before the cache lookup, so a deploy changes
the cache key. These files are the build's prerendered, public pages; a
signed-in or per-user page comes from the server, whose own `Cache-Control`
applies. On the ALB and API Gateway doors, the asset proxy answers a repeat
visit's `If-None-Match` for HTML with `304 Not Modified` too, and that 304
carries the same header rules as the 200, so a browser's stored copy keeps the
app's headers. The `'none'` door has no CDN in front of its S3 website and keeps
`no-cache, no-store, must-revalidate` on HTML.

## Access logging

CloudFront access logs are delivered to a dedicated, private S3 bucket.
`frontDoor.features.logging.version` picks the pipeline. The server origin's
API Gateway stage logs separately, to CloudWatch Logs, when
`frontDoor.features.serverOrigin.accessLogging` is on (see
[The server origin's REST API](#the-server-origins-rest-api-computetype-lambda)):

| | `'v1'` (default) | `'v2'` |
| --- | --- | --- |
| Mechanism | Legacy standard logging (inline on the distribution) | Standard logging v2 (CloudWatch Logs vended-logs delivery) |
| Log bucket ACLs | Required (`BUCKET_OWNER_PREFERRED`) | None (`BUCKET_OWNER_ENFORCED`) |
| S3 key layout | Flat prefix | Partitioned: `date` or Hive-compatible (`logging.partitioning`) |
| Record format | W3C tab-separated | `w3c` \| `plain` \| `json` \| `parquet` (`logging.format`) |
| CloudFront charge | None (S3 storage only) | Per-GB vended-logs delivery charge |
| Region constraint | Any | Delivery source must be us-east-1 |

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  frontDoor: {
    features: {
      logging: {
        enabled: true,
        version: 'v2',
        partitioning: 'hive',   // or 'date' (default). Athena/Glue-friendly.
        format: 'parquet',      // or 'w3c' (default), 'json', 'plain'
        retentionDays: 90,
      },
    },
  },
});
```

`version: 'v2'` needs the stack in us-east-1. Synth throws
`LoggingV2RegionError` in any other Region, and warns
`@aws-cdk-blocks/hosting:LoggingV2RegionUnresolved` when the stack's Region is
unresolved. `skipRegionValidation` skips this check along with the WAF, ACM
and Lambda Web Adapter Region checks.

The deprecated top-level `logging` prop of `Hosting` from `@aws-cdk-blocks/core`
accepts only `enabled` and `retentionDays`, so it always uses v1.

## SSR caching & cache-key credentials

`frontDoor.features.ssrDefaultTtl` (CloudFront door) enables CloudFront edge
caching of SSR responses that carry no explicit `Cache-Control` header. The
SSR cache key does not include `Authorization` or session cookies by default,
so one cached entry would answer requests regardless of their credentials.
Set `cacheKeyCookies` (your session cookie names) and/or `cacheKeyHeaders`
(for example `'authorization'`) so cached responses are keyed per credential.

| `frontDoor.features` option | Type | Default | Limit | Error |
|---|---|---|---|---|
| `ssrDefaultTtl` | `Duration` | `Duration.seconds(0)`: no caching unless the origin opts in | Edge TTLs are capped at 1 day | `SsrCacheKeyCredentialsRequiredError` when above 0 and neither `cacheKeyCookies` nor `cacheKeyHeaders` is set |
| `cacheKeyCookies` | `string[]` | none | 8 extra names by default (10 minus 2 reserved). Set `quotas.cacheKeyCookies` to your approved CloudFront quota. | `SsrCacheKeyCookieCapError` |
| `cacheKeyHeaders` | `string[]` | none | 5 extra names by default (10 minus 5 reserved). Set `quotas.cacheKeyHeaders` to your approved CloudFront quota. `accept-encoding` is handled automatically and not allowed. | `SsrCacheKeyHeaderCapError`, `SsrCacheKeyAcceptEncodingError` |
| `cacheGuardIgnoredCookies` | `string[]` | none | A name may not also be in `cacheKeyCookies` | `CacheGuardIgnoredCookieInCacheKeyError` |

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  frontDoor: {
    features: {
      ssrDefaultTtl: Duration.seconds(60),
      cacheKeyCookies: ['session'], // your session cookie name(s)
    },
  },
});
```

Of Nuxt's caching `routeRules`, `swr` and `cache` work: the server sends
`s-maxage` with `stale-while-revalidate`, and the edge caches the page.
`isr` does not cache on AWS: Nitro implements it only in its Vercel, Netlify
and Zeabur presets, not in the `aws-lambda` and `node-server` presets that
`Hosting` builds. A route whose only caching rule is `isr` is not cached, and
the build prints a warning naming it. Use `swr: <seconds>` instead.

For Nuxt and Nitro 2 apps, the server keeps what `swr` and `cache` store in an
S3 bucket, under the build id that also names the deployed assets, so a page cached by an earlier build,
whose script files the new build doesn't have, is not served after a deploy.
The cost is a cold cache after each deploy: the first request for each entry
renders or computes it again. That holds for everything in Nitro's `cache`
storage, so also for `defineCachedFunction`, `defineCachedEventHandler` and
what the app itself writes to `useStorage('cache')`. For data that must
outlive a deploy, use storage of your own. Entries are deleted after 7 days.
With `buildId: 'fixed'` in the `@aws-cdk-blocks/core` `Hosting`, the id, and so
the cache, changes only when the static files do: after a server-only change,
a cached page stays until it expires.
While a deploy is running, a cached page can briefly reference script files
that are not reachable yet, as an uncached page already can.

An app that uses Nitro 3 without Nuxt (the `nitro` package, as TanStack Start
does) gets no S3 cache from `Hosting`: each server instance keeps what `swr`
and `cache` rules cache in its own memory. The build prints a warning naming
those routes. To share the cache between instances, set `cache.driver: 'kv'`,
in a Nitro version that has it, with a storage they can all reach. The warning
can still appear then: a minified build hides the driver.

An app without Nuxt that declares both `nitropack` and `nitro` counts as a
Nitro 3 app. If it builds with `nitropack`, it gets no S3 cache either, and the
build prints a warning naming the routes that would use it. Remove `nitro` from
its `package.json` to keep the S3 cache.

For an app that builds with Nitro 3 and without Nuxt, the front door does not
apply the `headers`, `cors`, `redirect` and `proxy` route rules. The Nitro
server applies them to the requests it answers; files served from S3 don't get
those headers.

If such an app sets a `baseURL`, set `basePath` on `Hosting` to the same value
(`basePath: '/app'` for `baseURL: '/app/'`). Without it the browser gets a 404
for the app's scripts and styles. Synth warns with
`@aws-cdk-blocks/core:NitroBaseUrlWithoutBasePath` when it finds a `baseURL`
and no `basePath`; it can't find the `baseURL` of an app that replaces Nitro's
default error handler.

Browsers revalidate the files in such an app's `assets/` on each load, because
Vite also copies unhashed files from `public/assets/` there. If every file in
it has a content hash in its name, set `immutablePaths: ['assets/*']` on
`Hosting` to have browsers keep them for a year.

Synth checks only `ssrDefaultTtl`. It does not see routes the origin makes
cacheable (`s-maxage`, Next.js `revalidate`, Nuxt `routeRules`, Astro SSR).
For those, the construct installs a runtime cache guard in front of the SSR
server and of every other regional compute a route targets: Lambda handlers,
and Node.js servers on the Lambda Web Adapter or a Web Function. Where the
guard cannot be installed (for example a Lambda Web Adapter server that is not
Node.js, or a handler module missing from the bundle), synth warns
`@aws-cdk-blocks/hosting:SsrCacheGuardNotInstalled` and that server's responses
are cached as its `Cache-Control` says. The guard sends
`Cache-Control: private, no-store` instead of the origin's value when:

- the response sets cookies (`Set-Cookie`) and is not already `private` or
  `no-store` — CloudFront stores `Set-Cookie` with a cached object and replays
  it on every hit; or
- the request carries `Authorization` (unless `'authorization'` is in
  `cacheKeyHeaders`) or a cookie whose name is not in the cache key (the Next.js
  preview cookies, the skew-protection `__dpl` / `__Host-dpl` cookie and `cacheKeyCookies`),
  and the response is shared-cacheable: `s-maxage`, `public`, `max-age` without
  `private`, a future `Expires`, no caching headers while `ssrDefaultTtl > 0`,
  or an error status CloudFront caches without caching headers (404, 414 and
  500 to 504); or
- behind the CloudFront door or the stacked door, the response is
  shared-cacheable and its `Vary` names a request header that the server-route
  cache key does not hold, or is `Vary: *`. CloudFront ignores `Vary`, so it
  would store one copy and serve it for every value of that header (for
  example a page rendered from `Accept-Language`, served in the first
  visitor's language to everyone). `Accept-Encoding` is always in the key.
  The Next.js router headers (`RSC`, `Next-Router-State-Tree`,
  `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`) count
  as keyed too: the CloudFront door's key holds them as request headers, and
  the stacked door's holds the query string, whose `_rsc` parameter Next.js
  derives from them and `Next-Url`. On the CloudFront door `cacheKeyHeaders`
  are keyed as well, and `Next-Url` is not: Next.js adds `Vary: Next-Url` to
  App Router pages whose path an intercepting route can match (for example
  `app/@modal/(.)photos/[id]/page.tsx`), so on that door those pages are not
  edge-cached unless `next-url` is in `cacheKeyHeaders`. `Vary: Cookie` alone never leads to a rewrite: cookies
  follow the cookie rule above (and are all in the key behind the stacked
  door). The response keeps its `Vary`
  header for the browser, and the server logs once per header name why the
  guard rewrote it. The ALB, API Gateway and custom doors put no CloudFront
  cache the guard knows in front of the server, so `Vary` is not read there; or
- the request is credentialed as above, or the response sets cookies, and the
  response is a 500, 502, 503 or 504 with a positive `max-age` or `s-maxage`,
  or a future `Expires`, even when it is `private`, `no-store` or `no-cache`.
  CloudFront ignores those three directives on these statuses and caches the
  response for its own TTL.

When the guard rewrites `Cache-Control`, it also removes `Expires`.

Otherwise, responses that are already `private`/`no-store`, or `no-cache`
without `s-maxage`, are left as they are. To keep a credentialed route cacheable, list
its credential in `cacheKeyCookies`/`cacheKeyHeaders` so the cache is keyed per
credential. Any route that otherwise varies per user should still emit
`Cache-Control: private`.

To edge-cache a route that varies on a request header, add the header to the
cache key on the CloudFront door, so one copy is cached per value:

```ts
frontDoor: { features: { cacheKeyHeaders: ['accept-language'] } }
```

Behind the stacked door the server-route cache key holds no request headers
(only the query string, the Next.js `_rsc` parameter included, and every
cookie), so a route that varies on a header other than `Accept-Encoding`,
`Cookie` or the Next.js router headers is sent as `private, no-store`; put the
value in the path or the query string to cache it.

Client-side analytics and consent cookies (`_ga`, `_gid`, `_fbp`, a consent
manager's cookie) are not in the cache key, so by default a visitor carrying one
gets ISR/SSR pages as `private, no-store` and they are not edge-cached for that
visitor. List such cookies in `cacheGuardIgnoredCookies`
(`frontDoor.features.cacheGuardIgnoredCookies`) to have the guard ignore them.
They stay out of the cache key, so a listed cookie must never change what the
server renders.

```ts
frontDoor: { features: { cacheKeyCookies: ['session'], cacheGuardIgnoredCookies: ['_ga', '_gid', '_fbp'] } }
```

Behind the stacked door the server-route cache key holds every
cookie, so cookies (and `Vary: Cookie`) never lead to a rewrite there;
`Authorization`, `Set-Cookie` and a `Vary` header outside the key still do.

CloudFront caches the 500, 501, 502, 503 and 504 responses of an origin for the
error caching minimum TTL and, except for 501, does so whatever their
`Cache-Control` says. A distribution with a server (the CloudFront door and the
stacked door) therefore sets that TTL to 0 for those statuses,
keeping any error page configured for them. The minimum TTL is a floor: a
response that sets `max-age`, `s-maxage` or `Expires` is cached for the greater
of that time and the minimum, and for 500, 502, 503 and 504 CloudFront ignores
`private`, `no-store` and `no-cache` when it does.

The guard models CloudFront's own caching inputs only: `CDN-Cache-Control` and
`Surrogate-Control` are not CloudFront TTL inputs, so the guard does not read
them. It reads `Vary` only to find responses CloudFront would share across
values of a header outside the key (above); it never adds a header to the key.

CloudFront uses `max-age` as its edge TTL when `s-maxage` is absent, so a bare
`max-age` is cached at the edge and counts as shared-cacheable. A credentialed
route that should still be cached by the browser should send
`Cache-Control: private, max-age=…`, which the guard leaves unchanged, except
on a 500, 502, 503 or 504 (above).

The SSR cache policy caps edge TTLs at 1 day, whatever `s-maxage` the origin
sends. The cache-key limits in the table above are defaults, not hard caps.

Static and image routes are not keyed on `cacheKeyCookies` /
`cacheKeyHeaders`, and those cookies and headers are not forwarded to the
origin on those routes (an auth-gated image source does not receive them).

Image optimization requests (Next.js `/_next/image`, the Nuxt and Astro image
endpoints) share the default behavior's cache key, and the optimizer picks the
output format from the viewer's `Accept` header. CloudFront ignores
`Vary: Accept`, so on image routes the edge router joins the viewer's `Accept`
fields into one value, sends that value to the image optimizer as its only
`Accept` field, and writes a SHA-256 digest of it into an
`x-blocks-image-accept` header that the SSR cache policy keys on. The optimizer
negotiates on exactly the value the cache key covers, so viewers that accept,
reject (`image/webp;q=0`) or prefer different formats get separate cached
copies, and a long `Accept` reaches the origin once, not twice. `Accept` is
kept on image routes even when `cacheKeyHeaders` lists it (other
`cacheKeyHeaders` entries are dropped there). `Accept` itself stays out of the
default cache key,
so pages keep one cache entry whatever `Accept` the browser sends. The router
drops an `x-blocks-image-accept` header the viewer sends on any route, so with
an image optimizer that name is reserved and synth rejects it in
`cacheKeyHeaders`; without one the router leaves it alone. The header takes one
of the cache-key header slots; when `cacheKeyHeaders` already uses all five, it
stays out of the key and synth warns with
`@aws-cdk-blocks/hosting:ImageAcceptNotInCacheKey`.

### On-demand revalidation (Next.js)

OpenNext serves an ISR page with `s-maxage` set to the time left in its
`revalidate` window, and CloudFront keeps it for that long. So that
`revalidateTag()`, `revalidatePath()` and `res.revalidate()` show up at the
edge straight away, the Next.js server behind the CloudFront door invalidates
the distribution after each on-demand revalidation:

- `revalidateTag('posts')` invalidates every cached page that used data tagged
  `posts` (through `fetch` or `unstable_cache`), as listed in the tag cache.
- `revalidatePath('/blog/hello')` invalidates `/blog/hello`. A layout or
  dynamic-segment form (`revalidatePath('/blog/[slug]', 'page')`) invalidates
  the cached pages under it.
- Each page gets one wildcard path, `/blog/hello*`, which covers its HTML and
  RSC payload, its query-string variants (`/blog/hello?ref=x`, cached apart
  because the SSR cache policy keys on the query string) and its
  `trailingSlash: true` form (`/blog/hello/`). The wildcard also takes URLs
  that start with the same characters (`/blog/hello-world`, `/blog/hello/2`);
  those pages cost one extra origin request. The root page gets the exact `/`
  instead (a `/*` would purge the whole distribution), so its query-string
  variants keep their cached copy until their `s-maxage` runs out.
- A Pages Router page also gets its data route
  (`/_next/data/<build id>/blog/hello.json*`).
- With a `basePath` the paths are prefixed with it.
- CloudFront allows 15 wildcard paths in progress per account at once. A
  revalidation that needs more than 15 (16 App Router pages, or 8 Pages Router
  pages with their data routes) issues a single `/*` (`<basePath>*` with a
  `basePath`) instead. If CloudFront rejects a request because other
  invalidations are still in progress, the server retries once with that
  single `/*`.

Each revalidation issues one CloudFront invalidation request. CloudFront allows
1,000 invalidation paths a month at no charge and bills each path after that
(a `/*` counts as one). The construct gives the server
`cloudfront:CreateInvalidation` on its own distribution only, and the
distribution id through an SSM parameter (`ssm:GetParameter` on that parameter
only). An invalidation usually completes within seconds and can take a few
minutes. A revalidation still succeeds if the invalidation fails: the
error is logged in the server function's log group, and the edge keeps the old
page until its `s-maxage` runs out.

This is set up when the adapter generates `open-next.config.ts` (the default)
and the build uses `@opennextjs/aws` 4.1.14 or later (the adapter's default;
earlier releases don't pass `revalidateTag` to the handler). It is not set up
for an older `@opennextjs/aws`, a project with its own `open-next.config.ts`, a
build with `runtime: 'edge'` routes (OpenNext also compiles the config for the edge
runtime, where the handler can't run), a preview deploy without the tag cache,
or front doors other than CloudFront (they don't cache SSR responses). There,
an on-demand revalidation reaches the edge once the page's `s-maxage` runs out
(at most 1 day). To make it visible sooner, lower the page's `revalidate` (a
shorter `s-maxage`), or invalidate the paths yourself after revalidating them
(`aws cloudfront create-invalidation`).

## Custom domains (CloudFront door)

Configure a custom domain through `frontDoor.features.domain`
(`HostingDomainConfig`). The ALB and API Gateway doors take a regional
certificate instead (see [Front doors](#front-doors)). CloudFront only accepts
ACM certificates in us-east-1.

### Route 53 (automatic)

Provide `hostedZone` (the zone domain name) or `hostedZoneId`. The construct
provisions one DNS-validated ACM certificate that covers every name in
`domainName`, and creates the A and AAAA alias records for you. Validation is
automatic when the hosted zone is in the same account as the deployment, because
the construct writes the ACM validation records into the zone itself.

Every name must be in that hosted zone. With `hostedZone`, a name that doesn't
end with the zone name fails synth with `InvalidDomainConfigError`. With
`hostedZoneId` alone, synth doesn't check the names and a wrong one fails during
the deploy, so pass `hostedZone` too. A subdomain delegated to another
hosted zone passes the check but still fails during the deploy. If your names
are in more than one zone, follow
[Bring your own DNS](#bring-your-own-dns-manual) instead.

```ts
new HostingConstruct(stack, 'Hosting', {
  manifest,
  frontDoor: {
    features: {
      domain: {
        domainName: 'app.example.com',
        hostedZone: 'example.com', // a Route 53 zone you control
      },
    },
  },
});
```

Pass `hostedZoneId` when the stack has no `env: { account, region }`, for
example in a pipeline stage: it skips `HostedZone.fromLookup()`.

```ts
domain: {
  domainName: 'app.example.com',
  hostedZone: 'example.com',
  hostedZoneId: 'Z0123456789ABCDEFGHIJ',
}
```

### Bring your own DNS (manual)

If your DNS is not in Route 53, omit `hostedZone` and `hostedZoneId` and pass a
validated `certificate`, an ACM certificate in us-east-1. The construct
creates no DNS records:

```ts
domain: {
  domainName: 'app.example.com',
  certificate, // an ACM certificate in us-east-1 with status Issued
}
```

1. Before the deploy, request an ACM certificate in us-east-1 for your domain
   and validate it (add the ACM validation CNAME to your DNS, or use email
   validation). Wait until the certificate status is Issued.
2. Deploy the stack. It emits the CloudFront distribution domain as the
   `DistributionDomainName` output (for example `d1234abcd.cloudfront.net`).
3. In your DNS provider, create a CNAME from your domain to that value. For
   an apex domain, use an ALIAS or ANAME record if your provider supports it.

### Error behavior

- Omitting `hostedZone`, `hostedZoneId` and `certificate` throws
  `MissingCertificateError` at synth.
- A certificate outside us-east-1 fails synth with
  `InvalidCertificateRegionError`.

## CloudFront 5xx alarm outside us-east-1

CloudFront metrics are published only in `us-east-1`, and a CloudWatch alarm
evaluates only metrics of its own region. When the stack's region is not
`us-east-1`, `HostingConstruct` adds a companion stack named
`<stackName>-CfMonitoring-<addr>` in `us-east-1` with the CloudFront 5xx rate
alarm and its own encrypted SNS topic. There is no opt-out.

- Your `frontDoor.features.monitoring.subscriptions` apply to that topic too.
- The topic's ARN is the `MonitoringTopicArnUsEast1` output.
- Set `env: { account, region }` on the hosting stack when deploying outside
  `us-east-1`.
- With the region resolved and the account unresolved, only the CloudFront
  alarm is skipped, with a synth warning. All other alarms are kept.
- A stack with no `env` is environment-agnostic: its region is unresolved at
  synth. The alarm is then created in the hosting stack, where it works only
  if the stack is deployed to `us-east-1`. The CDK CLI deploys such a stack to
  the region it exports as `CDK_DEFAULT_REGION`, so synth reports
  `@aws-cdk-blocks/hosting:CloudFrontAlarmRegionUnresolved` as:
  - an info when that region is `us-east-1`. The alarm works there. It never
    fires if the same synthesized app is deployed to another region later.
  - a warning when it is any other region. The alarm never fires.
  - a warning when the variable is unset (a synth outside the CDK CLI). The
    region is unknown.

  In all three cases the fix is `env: { account, region }` on the stack.
- In `us-east-1` the alarm stays in the hosting stack.

Subscribe with endpoint subscriptions (`EmailSubscription` /
`UrlSubscription` from `aws-cdk-lib/aws-sns-subscriptions`):

```ts
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';

new HostingConstruct(this, 'Hosting', {
  // ...
  frontDoor: {
    features: {
      monitoring: {
        subscriptions: [new subs.EmailSubscription('oncall@example.com')],
      },
    },
  },
});
```

Lambda and SQS subscriptions are not supported. For a custom action, use the
alarms in `hosting.monitoring.alarms`.

Until an endpoint is subscribed, the alarms notify no one: an alarm changes
state in CloudWatch and nothing is sent. While an alarm topic has alarms and
no subscriber, synth prints an info,
`@aws-cdk-blocks/hosting:MonitoringAlarmTopicHasNoSubscribers`. It is an info
and not a warning because monitoring is on by default and a new app has no
endpoint to subscribe yet. To clear it, do one of these:

- Pass `monitoring.subscriptions`, as above.
- Subscribe an endpoint to the topic outside the app. Its ARN is the
  `MonitoringTopicArn` stack output (CDK prefixes the output key with the
  construct path and appends a hash). Synth can't see a subscription made
  outside the app, so acknowledge the info too.
- Add your own action to every alarm in `hosting.monitoring.alarms`.
- Acknowledge it, to leave the topics unsubscribed on purpose. Each topic
  reports on its own stack, and outside `us-east-1` the companion stack has
  the second one:

  ```ts
  import { Annotations, Stack } from 'aws-cdk-lib';

  for (const topic of hosting.monitoring?.alarmTopics ?? []) {
    Annotations.of(Stack.of(topic)).acknowledgeInfo(
      '@aws-cdk-blocks/hosting:MonitoringAlarmTopicHasNoSubscribers',
    );
  }
  ```

### Alarm topic cost

Each alarm topic is encrypted with its own customer-managed KMS key
(`Monitoring/AlarmTopicKey`), which costs about $1 a month whether or not an
alarm ever fires. The key rotates every year, and AWS KMS adds about $1 a month
after each of the first two rotations, so it costs about $3 a month from the
third year (see [AWS KMS pricing](https://aws.amazon.com/kms/pricing/)). Outside `us-east-1` the companion
`<stackName>-CfMonitoring-<addr>` stack has a second topic and a second key.
The topic can't use the AWS-managed key `alias/aws/sns` instead: its key
policy can't be edited and doesn't let CloudWatch publish, so every
notification would be dropped. `frontDoor.features.monitoring: { enabled: false }`
removes the topics, the keys and the alarms.

## Secrets & config

`secret('KEY')` and `config('KEY')` declare a value. The function you call
picks the store:

| Declare (infra) | Store | Read (runtime) |
| --- | --- | --- |
| `secret('KEY')` | AWS Secrets Manager (sensitive) | `getSecret('KEY')` |
| `config('KEY')` | AWS SSM Parameter Store (non-sensitive, free tier) | `getConfig('KEY')` |

### Declare — in your hosting infra

```ts
import { HostingConstruct } from '@aws-cdk-blocks/hosting/constructs';
import { secret, config } from '@aws-cdk-blocks/hosting';

new HostingConstruct(stack, 'Web', {
  manifest, // a DeployManifest from an adapter (see Quick start)
  environment: {
    STRIPE_KEY: secret('STRIPE_KEY'), // → Secrets Manager
    FEATURE_FLAGS: config('FEATURE_FLAGS'), // → SSM Parameter Store
  },
  // Optional per-kind namespace / cache config:
  secretStore: { prefix: '/myapp/secrets' },
  configStore: { prefix: '/myapp/config', cacheTtlSeconds: 30 },
});
```

| Option of `secretStore` / `configStore` | Default | Description |
|---|---|---|
| `prefix` | `/hosting/secrets`, `/hosting/config` | Store path prefix. A value is stored at `<prefix>/<key>`. |
| `stage` | none | A value resolves to `<prefix>/<stage>/<key>` and falls back to the shared `<prefix>/<key>`. |
| `cacheTtlSeconds` | none | Seconds the getter reuses a fetched value. Omitted or `0`: for the life of the process. |

The marker is inert (`{ key, kind }`) and safe to commit. Only the store
locator is injected, never the value. The compute role is granted read on that
one resource (`secretsmanager:GetSecretValue` / `ssm:GetParameter`, scoped to
the exact ARN) plus `kms:Decrypt`.

`environment` accepts both `secret()` and `config()`. On `HostingConstruct`,
`domain.domainName` is a plain `string | string[]`. Only
`await Hosting.create(...)` (`Hosting` from `@aws-cdk-blocks/core`) resolves a
marker at synth, and there it accepts only `config()` or a plain string, never
`secret()`: the resolved value is written into the CloudFormation template.

**Bring your own:** `environment` also accepts an existing CDK `ISecret` /
`IParameter` handle. The construct grants read through the handle and injects
its locator, so `getSecret` / `getConfig` read it the same way.

### Read — in your Hosting SSR / server code

```ts
import { getSecret, getConfig } from '@aws-cdk-blocks/hosting';

const key = await getSecret('STRIPE_KEY'); // Secrets Manager
const flags = await getConfig('FEATURE_FLAGS'); // SSM
```

- Each getter reads `process.env.KEY` first, so local development needs no
  AWS.
- Locally, put the value in `.env.local`. `npm run dev` and `npm run sandbox`
  load that file into the backend and do not load `.env`: with a value only
  in `.env`, both getters throw `no value found`.
- Next.js SSR code under `next dev` also reads `.env`, because Next.js loads
  it.
- On a deployed function the getter fetches and decrypts the value from its
  store and caches it for the life of the process, or for `cacheTtlSeconds`
  (a rotated value is then read without a redeploy).
- When the store does not answer, the getter throws an error that names the
  key, after three attempts that each end after 5 seconds without data. A
  function in a VPC needs a route to the store: a NAT gateway or a VPC
  endpoint.
- Only the SSR/server functions Hosting deploys for your site get the store
  locator and the read grant. The AWS CDK Blocks API backend
  (`cdk-blocks/index.ts`) does not, and a sandbox does not deploy Hosting, so
  there the getters see only `.env.local`. A static site has no Hosting
  compute, so nothing reads the stored value. For a value your API code reads,
  use the [`Secret`](../bb-secret/README.md) or
  [`AppSetting`](../bb-app-setting/README.md) block.

### Type-safe keys (`hosting-typegen`)

`getSecret` / `getConfig` accept any `string` until you run `hosting-typegen`
(wire it as `"typegen": "hosting-typegen"`), which narrows them to the
declared keys with no call-site change:

```bash
npx hosting-typegen           # scan secret()/config() calls → .cdk-blocks/hosting-values.d.ts
npx hosting-typegen --watch   # regenerate on every save (run alongside your dev server)
npx hosting-typegen --check   # CI: fail if that file is stale
```

In an AWS CDK Blocks app, `npm run dev` runs the generate-and-watch step itself
when the app calls `secret()` / `config()`. In a standalone hosting app, run
`hosting-typegen --watch` beside the dev server or add a `"predev"` hook.

The scan is static: the app is not run and no AWS credentials are needed. A
key that is not declared with the matching function is a compile error:

```ts
await getSecret('STRIPE_KEY'); // ✅ declared with secret()
await getSecret('STRIPE_KYE'); // ❌ compile error — not a declared secret key
```

Add the generated file to your `tsconfig.json` `include`. Do not edit it by
hand: the tool regenerates it.

```jsonc
{ "include": ["src", "cdk-blocks", ".cdk-blocks/**/*.d.ts"] }
```

The file is safe to delete (the keys fall back to `string`) and safe to
`.gitignore`. A `secret(myVar)` with a non-literal key is reported and
skipped. A synth-only `domain` / `connectionArn` key may appear in
autocomplete even though it is not readable at runtime.

Typegen reads your source with the compiler API of TypeScript 5.3 or later, or
of TypeScript 6. TypeScript 7 replaced that API, so with it `hosting-typegen`
warns, writes nothing and exits 0, and `hosting-typegen --check` exits 1. To
keep TypeScript 7 for `tsc` and add the TypeScript 6 API for typegen, install
both:

```bash
npm i -D @typescript/native@npm:typescript@^7 typescript@npm:@typescript/typescript6@^6
```

### Typed, parsed values with a schema

Pass a Standard Schema (Zod, Valibot, ArkType) to get a typed, JSON-parsed
value instead of a `string`:

```ts
// declare
import { z } from 'zod';
environment: { FEATURE_FLAGS: config('FEATURE_FLAGS', { schema: z.object({ beta: z.boolean() }) }) }

// read — no JSON.parse, no `any`
const { beta } = await getConfig('FEATURE_FLAGS');   // typed as { beta: boolean }
```

Declaring a schema sets a flag at synth: `getConfig` and `getSecret` JSON-parse
that key on read, even without `hosting-typegen`. Typegen gives the getter the
schema's static output type. The schema (`StandardSchemaV1`) does not run at
runtime: the stored value is parsed, not validated.

### Transport markers across a JSON / build boundary

A marker does not survive `JSON.stringify` → `JSON.parse`:
`isManagedValue()` returns `false` afterwards. To carry markers through JSON,
for example in a build environment variable that a later build phase reads,
use the codec:

```ts
import { config, isSecret, managedValueReplacer, managedValueReviver, secret } from '@aws-cdk-blocks/hosting';

// Producer (phase 1): stringify with the replacer, stash in an env var.
process.env.STAGE_CONFIG = JSON.stringify({ domain: config('DOMAIN'), apiKey: secret('API_KEY') }, managedValueReplacer);

// Consumer (phase 2, possibly a different process): parse with the reviver.
const cfg = JSON.parse(process.env.STAGE_CONFIG, managedValueReviver);
isSecret(cfg.apiKey); // true
```

`managedValueReplacer` / `managedValueReviver` are `JSON.stringify` /
`JSON.parse` hooks for a whole, possibly nested, object. `encodeManagedValue`
/ `decodeManagedValue` convert a single value.

The wire format is a published, cross-build compatibility boundary:

- Each encoded value carries a protocol version
  (`MANAGED_VALUE_JSON_VERSION`). The decoder rejects versions it doesn't
  understand rather than silently misreading a different producer's data.
- `decodeManagedValue(v: unknown)` throws `ManagedValueCodecError` on an
  unsupported version, an unknown kind, an invalid key or any other malformed
  shape.
- `managedValueReviver` never throws: it leaves anything that is not an exact
  wire value untouched.
- Only an object whose sole property is the codec tag is revived. An object
  with the tag and other fields is left as is.
- `schema` is not transported. The decoded marker still JSON-parses its
  value; declare the schema again on the consuming side to get its type.

### Set the values (out of band, never in git)

Standalone hosting apps get two bundled CLIs:

```bash
# Secrets Manager — a secret value is NEVER taken from argv (it would land in
# shell history). Omit the value for a hidden prompt, or pipe it via --value-stdin:
npx hosting-secret set STRIPE_KEY --prefix /myapp/secrets --region us-east-1   # hidden prompt
cat key.txt | npx hosting-secret set STRIPE_KEY --value-stdin --prefix /myapp/secrets
npx hosting-secret list --prefix /myapp/secrets
npx hosting-secret remove STRIPE_KEY --prefix /myapp/secrets               # recoverable
npx hosting-secret remove STRIPE_KEY --force --yes --prefix /myapp/secrets # immediate, no recovery

# SSM Parameter Store — a config value is non-sensitive, so a positional value is fine:
npx hosting-config set FEATURE_FLAGS '{"beta":true}' --prefix /myapp/config
```

- `set` creates the entry or overwrites it, with no overwrite confirmation. Run it again to
  rotate a value.
- `hosting-secret set KEY value` is an error: a secret value comes from the
  hidden prompt or `--value-stdin`.
- `hosting-config set` also accepts `--value-stdin` and the prompt.
- `list` prints names only.
- `remove` on a secret is recoverable by default (Secrets Manager's recovery
  window). `--force` deletes immediately. It needs `--yes` (or `-y`) in every
  stage and prints a warning that names the stage, or says that the un-staged
  value is shared by every stage, production included.
- `remove` on a config value is always immediate (SSM Parameter Store has no
  recovery window) and needs no `--yes`.

### Region, prefix and `stage` limits

- `--region` (or `AWS_REGION`) must match the region the app deploys to, or
  the deploy reports the value as "not set".
- The default prefixes (`/hosting/secrets`, `/hosting/config`) are
  account-global. When more than one app deploys to the same account, give
  each its own `secretStore.prefix` / `configStore.prefix` and the matching
  CLI `--prefix`, or their same-named values collide.
- `stage` is not a security boundary. A stage's compute can read both its
  stage value and the shared `<prefix>/<key>` value, so every stage sharing a
  prefix can read the shared value. Put production-only secrets in a
  stage-scoped slot and only a safe cross-stage default (for example a sandbox
  credential) in the shared slot. Two constructs sharing a prefix are not
  isolated from each other.

## Errors

The errors below are `HostingError`s (`@aws-cdk-blocks/hosting/error`), thrown at
synth. `error.name` and `error.code` hold the name in the table, and
`error.resolution` says how to fix it.

| `error.name` | Thrown when |
|---|---|
| `AlbCertificateNeedsDomainError` | `{ kind: 'alb', certificate }` has no `features.domain`. |
| `CacheGuardIgnoredCookieInCacheKeyError` | A cookie is in both `cacheKeyCookies` and `cacheGuardIgnoredCookies`. |
| `EdgeComputeRequiresRegionError` | The app has Lambda@Edge compute and the stack has no explicit region. |
| `EdgeRouteNeedsCloudFrontDoorError` | A Lambda@Edge compute is behind a door other than CloudFront. |
| `EmptyGeoRestrictionError` | `geoRestriction.countries` is empty. |
| `FrontDoorSettingConflictError` | A setting is set both as a top-level prop and in `frontDoor.features`. |
| `HttpErrorStatusErrorPagesError` | `Hosting` from `@aws-cdk-blocks/core` sees an `ApiNamespace` with `httpErrorStatus: true` and a CloudFront 403 / 404 error page. |
| `InvalidCertificateRegionError` | The CloudFront door's `certificate` is not in us-east-1. |
| `InvalidFrontDoorOptionError` | A door option is unknown for the kind or has the wrong type. |
| `InvalidFrontDoorSettingError` | A `features` setting has an unknown key, an unknown `geoRestriction.type`, or a `serverOrigin.verifySecretRotation` that is not a non-negative integer. |
| `InvalidSkewProtectionMaxAgeError` | `skewProtection.maxAge` exceeds `storage.buildRetentionDays`. |
| `InvalidWebFunctionOptionError` | `maxConcurrencyPerEnvironment` is not an integer in 1–128, `maxEnvironments` is not an integer in 2–10000, or `rateLimit` is not 0, 100–1000 in steps of 100, or 2000–10000 in steps of 1000. |
| `LoggingV2RegionError` | `logging.version: 'v2'` in a stack outside us-east-1. |
| `MiddlewareNeedsCloudFrontDoorError` | The app's Next.js middleware is built as a separate Lambda@Edge function (`middleware: { external: true }` in a hand-written `open-next.config.ts`) and the door is not CloudFront. Middleware bundled into the server function (the default) works behind every door. |
| `MissingCertificateError` | A `domain` has no `hostedZone`, no `hostedZoneId` and no `certificate`. |
| `MissingFrontDoorUrlError` | A custom door's `build` returns no `url`. |
| `OriginSecretOverPlainHttpError` | Production synth of a `stacked` door whose edge → router hop is plain HTTP to an internet-facing router, without `allowPlainHttp: true`. |
| `PlainHttpFrontDoorError` | Production synth of an `alb` or `custom` door served over plain HTTP with an API, without `allowPlainHttp: true`. |
| `RestFrontDoorNeedsDomainError` | `{ kind: 'apiGateway', api: 'rest' }` has no custom domain. |
| `SsrCacheKeyAcceptEncodingError` | `cacheKeyHeaders` includes `accept-encoding`. |
| `SsrCacheKeyCookieCapError` | Extra cookie names plus the 2 reserved names exceed `quotas.cacheKeyCookies` (10 by default). |
| `SsrCacheKeyCredentialsRequiredError` | `ssrDefaultTtl` is above 0 and neither `cacheKeyCookies` nor `cacheKeyHeaders` is set. |
| `SsrCacheKeyHeaderCapError` | Extra header names plus the 5 reserved names exceed `quotas.cacheKeyHeaders` (10 by default). |
| `StackedRouterCertificateNeedsDomainError` | `Hosting` from `@aws-cdk-blocks/core`: the stacked door's router has a `certificate` and no `features.router.domain`. |
| `StreamingServerNeedsStreamingDoorError` | A streaming server handler is behind a door that invokes it without streaming. |
| `TooManyCacheBehaviorsError` | The default behavior plus the additional CloudFront cache behaviors exceed `quotas.cacheBehaviors`. |
| `UnsupportedComputeFrontDoorError` | `compute.type: 'web-function'` behind a door other than CloudFront. |
| `UnsupportedFrontDoorError` | `frontDoor` is not a front door, `'none'` is set for an app with a server, or a custom door fails the wiring check. |
| `UnsupportedFrontDoorSettingError` | The door kind doesn't implement a setting. |
| `UnsupportedSvelteKitVersionError` | The installed `@sveltejs/kit` is not SvelteKit 2 (`>=2.0.0 <3.0.0`). Thrown before the app's build runs. |
| `UnsupportedRoutePatternError` | ALB: one pattern has more than six wildcards. API Gateway: a backend route has a wildcard other than one trailing `/*`. |
| `WafRegionError` | A CloudFront-scoped WAF is enabled in a known region outside us-east-1 and region validation isn't skipped. |
| `WebFunctionPolicyAlreadySetError` | `allowCloudFrontInvoke()` was called twice on the same Web Function. |
| `WebFunctionUnsupportedComputeError` | `compute.type: 'web-function'` with a compute that is not an HTTP-server build. |
| `WebFunctionUnsupportedRegionError` | `compute.type: 'web-function'` in a Region without Lambda Web Functions. |

The adapters and the construct throw further `HostingError`s for build
failures and invalid props. Two errors are not `HostingError`s:

- `ManagedValueCodecError` (from `@aws-cdk-blocks/hosting`): `decodeManagedValue`
  got a malformed value or an unsupported version.
- `InsecureTransportException`: thrown by `Auth` at sign-in behind a
  plain-HTTP door (see
  [Running a plain-HTTP door in production](#running-a-plain-http-door-in-production)).

## License

Apache-2.0

The bundled Lambda handlers in `dist/constructs/` (`kv_keys_handler_bundle.mjs`,
`web_function_policy_handler_bundle.mjs`) include third-party npm packages. Their
names, versions, licenses and license texts are in
`dist/constructs/THIRD-PARTY-LICENSES.txt`, generated by the build and shipped in
the package.
