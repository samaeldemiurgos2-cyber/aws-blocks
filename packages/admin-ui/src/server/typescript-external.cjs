// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// What `import ts from 'typescript'` resolves to in the Next build, through
// `turbopack.resolveAlias` in next.config.ts (see DESIGN.md, D1b). The comment
// in the call keeps Turbopack from rewriting it to `typescript-<hash>`, a name
// only a symlink in `.next/node_modules` serves and npm does not pack. The
// published build keeps `require("typescript")`, which Node resolves from the
// app this package is installed in.
module.exports = require(/* turbopackIgnore: true */ 'typescript');
