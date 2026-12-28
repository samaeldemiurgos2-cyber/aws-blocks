---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

The local dev server now tells the browser to call the API at the same-origin `/cdk-blocks/api` for every bind address, not only for `0.0.0.0` or `::`. It used to serve `http://localhost:<port>/cdk-blocks/api` from `/.blocks-sandbox/config.json`, so a page opened at `http://127.0.0.1:<port>` made its API calls to another origin. `.cdk-blocks-sandbox/config.json` on disk and the `BLOCKS_API_URL` the dev server gives the frontend command keep the absolute URL, because Node.js clients and codegen read them and have no page origin.
