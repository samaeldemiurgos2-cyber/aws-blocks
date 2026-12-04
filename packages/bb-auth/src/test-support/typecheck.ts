// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Typecheck snippets of customer code against the real, built packages: the
 * files are written under this package's `dist/`, so `@aws-cdk-blocks/*` resolve
 * through the workspace `node_modules` exactly as an app's would.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** `packages/bb-auth`. */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The repo root. */
export const REPO_ROOT = join(PACKAGE_DIR, '..', '..');

/** A scratch directory inside `dist/`, so package resolution works. Remove it with {@link removeScratch}. */
export function scratchDir(label: string): string {
	const base = join(PACKAGE_DIR, 'dist', '.typecheck-scratch');
	mkdirSync(base, { recursive: true });
	return mkdtempSync(join(base, `${label}-`));
}

export function removeScratch(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

/** Write `files` (relative path → text) under `dir`. */
export function writeFiles(dir: string, files: Record<string, string>): string[] {
	return Object.entries(files).map(([rel, text]) => {
		const abs = join(dir, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, text);
		return abs;
	});
}

/**
 * Typecheck `rootFiles` the way a CDK Blocks app is compiled (strict, ESM,
 * bundler resolution, default conditions → the mock entry's types). Returns
 * the formatted diagnostics; empty means it compiles.
 */
export function typecheck(
	rootFiles: readonly string[],
	paths: Record<string, string[]> = {},
	createHost: (options: ts.CompilerOptions) => ts.CompilerHost = ts.createCompilerHost,
): string[] {
	const options: ts.CompilerOptions = {
		strict: true,
		noEmit: true,
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: ['lib.es2022.d.ts', 'lib.esnext.array.d.ts', 'lib.dom.d.ts'],
		types: ['node'],
		skipLibCheck: true,
		esModuleInterop: true,
		...(Object.keys(paths).length > 0 ? { paths } : {}),
	};
	const program = ts.createProgram(rootFiles, options, createHost(options));
	return ts.getPreEmitDiagnostics(program).map((d) => {
		const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
		if (!d.file || d.start === undefined) return msg;
		const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
		return `${d.file.fileName.slice(PACKAGE_DIR.length + 1)}:${line + 1}:${character + 1} ${msg}`;
	});
}

/** Share declaration parses between snippets in one suite, never Programs, resolutions, or diagnostics. */
export function createSnippetChecker() {
	const registry = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, ts.sys.getCurrentDirectory());
	let previous: (() => void)[] = [];
	const dispose = () => {
		for (const release of previous) release();
		previous = [];
	};
	function check(files: readonly string[], paths: Record<string, string[]> = {}) {
		const current: (() => void)[] = [];
		try {
			const diagnostics = typecheck(files, paths, (options) => {
				const host = ts.createCompilerHost(options);
				const read = host.getSourceFile;
				host.getSourceFile = (name, format, onError, fresh) => {
					if (fresh || typeof format === 'number' || !/\.d\.[cm]?ts$/i.test(name)) {
						return read(name, format, onError, fresh);
					}
					const text = host.readFile(name);
					if (text === undefined) return undefined;
					const version = createHash('sha256').update(text).digest('hex');
					const snapshot = ts.ScriptSnapshot.fromString(text);
					const source = registry.acquireDocument(name, options, snapshot, version, ts.ScriptKind.TS, format);
					current.push(() => registry.releaseDocument(name, options, ts.ScriptKind.TS, format.impliedNodeFormat));
					return source;
				};
				return host;
			});
			// Retain just this check's declarations until the next check acquires what it needs.
			dispose();
			previous = current;
			return diagnostics;
		} catch (error) {
			for (const release of current) release();
			throw error;
		}
	}
	return { check, dispose };
}
