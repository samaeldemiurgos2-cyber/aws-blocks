// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** What the app itself declares in its `package.json`. */
import * as fs from 'fs';
import * as path from 'path';

/**
 * Read the merged dependency map from the project's `package.json`.
 *
 * Merges `dependencies` + `devDependencies` + `peerDependencies` (later
 * sources win, matching install resolution order). Returns `{}` for any
 * read or parse failure — callers that need a hard error on syntax
 * problems should use `readProjectDepsStrict` instead.
 * @param projectDir - absolute path to the project root
 */
export const readProjectDeps = (projectDir: string): Record<string, string> => {
	const pkgPath = path.join(projectDir, 'package.json');
	if (!fs.existsSync(pkgPath)) return {};
	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		return {
			...pkg.dependencies,
			...pkg.devDependencies,
			...pkg.peerDependencies,
		};
	} catch {
		return {};
	}
};

/**
 * How to deploy the server of an app that declares `nitro` or TanStack Start,
 * or `undefined` for any other app. For the errors about missing build output:
 * such an app can also build a static site, so it is treated as `spa` when it
 * sets `buildOutputDir`, or has TanStack Start without `nitro`.
 * @param projectDir - absolute path to the project root
 */
export const nitroServerHint = (projectDir: string): string | undefined => {
	const deps = readProjectDeps(projectDir);
	if ('nitro' in deps) {
		return (
			"This app depends on `nitro`. To deploy its server, set `framework: 'nitro'` and remove `buildCommand` and " +
			'`buildOutputDir`. To deploy a static build, set `buildOutputDir` to the directory that has its index.html.'
		);
	}
	const start = ['@tanstack/react-start', '@tanstack/solid-start', '@tanstack/vue-start'].find(
		(name) => name in deps,
	);
	if (!start) return undefined;
	return (
		`This app uses ${start}, whose server Hosting deploys through Nitro. Install \`nitro\`, add the Nitro plugin ` +
		"(`nitro()` from `nitro/vite`) to the Vite config, set `framework: 'nitro'` and remove `buildCommand` and " +
		"`buildOutputDir`. For a TanStack Start SPA-mode build, set `spa.prerender.outputPath: '/index'` in `tanstackStart()` " +
		"(the default writes `_shell.html`, which Hosting doesn't deploy as the start page) and set `buildOutputDir` to the " +
		'directory that has its index.html.'
	);
};
