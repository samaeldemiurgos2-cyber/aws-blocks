---
'@aws-cdk-blocks/bb-container-compute': patch
'@aws-cdk-blocks/bb-compute': patch
'@aws-cdk-blocks/core': patch
---

The default container image moves from Debian 12 to Debian 13: `node:24-slim` becomes `node:24-trixie-slim` (Node 24.23.0), still ECR Public's mirror of the Docker official image and still pinned by its multi-arch index digest. Debian 13 is the current stable release, and this image carries `pam` and `zlib` security fixes that the Debian 12 image was still missing. A container compute on the default image picks it up on the next deploy, with no code change: it still runs as the `node` user (uid/gid 1000), boots from `/home/node/app` and starts in `/home/node`. What changes is the system underneath: glibc goes from 2.36 to 2.41 and the Debian system libraries move to their Debian 13 versions, so re-test a native addon or binary that was built against Debian 12 libraries, and `/home/node` is now readable only by the `node` user (mode 700, was 755). A custom `image` is unaffected. To stay on Debian 12, set `image` to a `node:24-bookworm-slim` reference pinned by digest; like any custom image, it runs as its own default user (root) and boots from `/app`.
