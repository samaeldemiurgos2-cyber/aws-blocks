// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, execSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { resolveInput, findPackageJson } from './resolve.js';
import { generateBinShim, generatePackageJson, generateTsconfig, vendorBins } from './generate.js';
import { addToWorkspaces } from './workspace.js';
import { writeMigrationInstructions } from './instructions.js';
import { writeJson } from './fs.js';

const VENDOR_DIR = 'vendor';
/** Prefix of the working directories a run creates under vendor/ and removes when it ends. */
const WORK_DIR_PREFIX = '.vendorize-';
/** A published version: digits, dots and semver's prerelease/build characters only. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** An npm package name: lowercase, with only the URL-safe punctuation npm allows. */
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

export interface VendorizeOptions {
  force?: boolean;
}

/** A failure reported to the user as-is (one line per entry) before exiting with code 1. */
class VendorizeError extends Error {
  constructor(readonly lines: string[]) {
    super(lines[0]);
  }
}

/** A package directory to copy from, plus cleanup for a temporary download. */
interface PackageSource {
  dir: string;
  cleanup(): void;
}

export function vendorize(input: string, options: VendorizeOptions = {}): void {
  const projectRoot = findProjectRoot();
  reportStrandedCopies(projectRoot);
  const { packageName, packageJsonPath } = resolveInput(input);
  const shortName = packageName.replace(/^@[^/]+\//, '');
  const destDir = join(projectRoot, VENDOR_DIR, shortName);

  // Check if already vendorized
  if (existsSync(destDir) && !options.force) {
    console.error(`Error: ${packageName} is already vendorized at ${VENDOR_DIR}/${shortName}/`);
    console.error('Use --force to remove the existing copy and re-vendorize from the published source.');
    process.exit(1);
  }

  const source = orExit(() => locateSource(projectRoot, packageName, packageJsonPath, destDir));
  if (existsSync(destDir)) console.log(`Replacing existing ${VENDOR_DIR}/${shortName}/ (--force)...`);
  orExit(() => copyIntoVendor(projectRoot, source.dir, packageName, shortName), source.cleanup);
  source.cleanup();

  // Remove any nested copy of this package inside the umbrella blocks package.
  // npm may install a nested copy if versions don't align. Removing it forces
  // Node to resolve through the hoisted workspace symlink.
  const blocksPkgJson = findPackageJson('aws-cdk-blocks');
  if (blocksPkgJson) {
    const blocksDir = dirname(blocksPkgJson);
    const nestedPath = join(blocksDir, 'node_modules', ...packageName.split('/'));
    if (existsSync(nestedPath)) {
      rmSync(nestedPath, { recursive: true });
    }
  }

  console.log('');
  console.log(`✅ Vendorized ${packageName}`);
  console.log(`   Source: ${VENDOR_DIR}/${shortName}/src/`);
  console.log(`   Migration notes: ${VENDOR_DIR}/${shortName}/VENDORIZE.md`);
}

/**
 * Pick the package to copy from, before anything under vendor/ changes.
 *
 * Once a package is vendorized, `node_modules/<pkg>` links to `vendor/<pkg>`
 * itself, so re-vendorizing downloads the published tarball of the vendored
 * version instead.
 */
function locateSource(projectRoot: string, packageName: string, packageJsonPath: string, destDir: string): PackageSource {
  const installedDir = realpathSync(dirname(packageJsonPath));
  if (!existsSync(destDir) || !isInside(installedDir, realpathSync(destDir))) {
    return { dir: installedDir, cleanup: () => {} };
  }

  const shortName = packageName.replace(/^@[^/]+\//, '');
  const version: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf-8')).version;
  if (typeof version !== 'string' || version === '') {
    throw new VendorizeError([
      `Error: ${VENDOR_DIR}/${shortName}/package.json has no "version", so the published version to re-vendorize from is unknown.`,
      `Nothing was changed. Set "version" in ${VENDOR_DIR}/${shortName}/package.json and run the command again.`,
    ]);
  }
  if (!VERSION_PATTERN.test(version)) {
    throw new VendorizeError([
      `Error: ${VENDOR_DIR}/${shortName}/package.json has "version": ${JSON.stringify(version)}, which is not a published version.`,
      `Nothing was changed. Set "version" in ${VENDOR_DIR}/${shortName}/package.json to the published version it came from and run the command again.`,
    ]);
  }
  if (!PACKAGE_NAME_PATTERN.test(packageName)) {
    throw new VendorizeError([
      `Error: ${JSON.stringify(packageName)} is not a published package name, so there is no published source to re-vendorize from.`,
      `Nothing was changed: ${VENDOR_DIR}/${shortName}/ is untouched.`,
    ]);
  }

  console.log(`node_modules/${packageName} is the vendorized copy; downloading the published ${packageName}@${version}...`);
  return downloadPublished(projectRoot, packageName, version, shortName);
}

/**
 * `npm pack` the published `<packageName>@<version>` into a working directory
 * under vendor/ and unpack it. Called only when vendor/<pkg> exists, so vendor/ does.
 */
function downloadPublished(projectRoot: string, packageName: string, version: string, shortName: string): PackageSource {
  const tempDir = mkdtempSync(join(projectRoot, VENDOR_DIR, `${WORK_DIR_PREFIX}download-`));
  const cleanup = () => removeWorkDir(tempDir);
  try {
    // Run from the app so its .npmrc (registry, auth) applies. Arguments go to
    // npm as an argv array; Windows needs a shell to run the `npm.cmd` shim,
    // which is safe because the package name matched PACKAGE_NAME_PATTERN,
    // the version matched VERSION_PATTERN and the relative destination is
    // `vendor/.vendorize-download-<random>`, so none holds a space or a
    // shell-significant character.
    execFileSync('npm', ['pack', `${packageName}@${version}`, '--pack-destination', relative(projectRoot, tempDir)], {
      cwd: projectRoot,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    const tarball = readdirSync(tempDir).find(name => name.endsWith('.tgz'));
    if (!tarball) throw new Error(`npm pack ${packageName}@${version} produced no tarball`);
    execFileSync('tar', ['-xzf', tarball], { cwd: tempDir, stdio: 'pipe' });
    return { dir: join(tempDir, 'package'), cleanup };
  } catch (err) {
    cleanup();
    throw new VendorizeError([
      `Error: Could not download the published ${packageName}@${version} to re-vendorize from.`,
      ...errorDetail(err),
      `Nothing was changed: ${VENDOR_DIR}/${shortName}/ is untouched.`,
    ]);
  }
}

/**
 * Build the vendored copy in a staging directory, then swap it in for
 * vendor/<pkg> and re-link. On any failure the previous vendor/<pkg> (if any)
 * and the root package.json are restored.
 */
function copyIntoVendor(projectRoot: string, sourceDir: string, packageName: string, shortName: string): void {
  const srcDir = join(sourceDir, 'src');
  if (!existsSync(srcDir)) {
    throw new VendorizeError([
      `Error: Package ${packageName} does not include src/ directory.`,
      'Only packages with published source can be vendorized.',
    ]);
  }

  const originalPkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf-8'));
  const appPkgPath = join(projectRoot, 'package.json');
  const appPkgBefore = readFileSync(appPkgPath, 'utf-8');
  const appPkg = JSON.parse(appPkgBefore);
  const vendorRoot = join(projectRoot, VENDOR_DIR);
  const destDir = join(vendorRoot, shortName);

  console.log(`Vendorizing ${packageName} → ${VENDOR_DIR}/${shortName}/`);

  mkdirSync(vendorRoot, { recursive: true });
  const workDir = mkdtempSync(join(vendorRoot, WORK_DIR_PREFIX));
  const stagingDir = join(workDir, 'new');
  const backupDir = join(workDir, 'old');
  const hadOld = existsSync(destDir);
  let movedOld = false;
  let movedNew = false;
  let installing = false;
  try {
    cpSync(srcDir, join(stagingDir, 'src'), { recursive: true });
    const bins = vendorBins(originalPkg).filter(bin => existsSync(join(stagingDir, bin.entry)));
    for (const bin of bins) {
      mkdirSync(dirname(join(stagingDir, bin.shim)), { recursive: true });
      writeFileSync(join(stagingDir, bin.shim), generateBinShim(bin), { mode: 0o755 });
    }
    const tsxRange: string | undefined = appPkg.dependencies?.tsx ?? appPkg.devDependencies?.tsx;
    writeJson(join(stagingDir, 'package.json'), generatePackageJson(originalPkg, bins, tsxRange));
    writeJson(join(stagingDir, 'tsconfig.json'), generateTsconfig());
    writeMigrationInstructions(stagingDir, packageName, shortName, bins.map(bin => bin.name));

    if (existsSync(destDir)) {
      renameSync(destDir, backupDir);
      movedOld = true;
    }
    renameSync(stagingDir, destDir);
    movedNew = true;
    addToWorkspaces(projectRoot, `${VENDOR_DIR}/${shortName}`);

    console.log('Re-linking workspaces...');
    installing = true;
    execSync('npm install', { cwd: projectRoot, stdio: 'inherit' });
  } catch (err) {
    // Each step runs even when an earlier one fails: a locked file in the new
    // copy must not also leave package.json changed.
    const undoErrors: string[] = [];
    const undo = (step: () => void) => {
      try {
        step();
      } catch (undoErr) {
        undoErrors.push(...errorDetail(undoErr));
      }
    };
    if (movedNew) undo(() => rmSync(destDir, { recursive: true, force: true }));
    if (movedOld) undo(() => renameSync(backupDir, destDir));
    undo(() => writeFileSync(appPkgPath, appPkgBefore));
    const stranded = existsSync(backupDir);
    if (!stranded) removeWorkDir(workDir);
    const outcome = movedOld
      ? `Restored the previous ${VENDOR_DIR}/${shortName}/ and package.json.`
      : movedNew
        ? `Removed the partial ${VENDOR_DIR}/${shortName}/ and restored package.json.`
        : `Nothing was changed${hadOld ? `: ${VENDOR_DIR}/${shortName}/ is untouched` : ''}.`;
    throw new VendorizeError([
      `Error: Could not vendorize ${packageName}.`,
      ...errorDetail(err),
      ...(undoErrors.length > 0 ? ['Undoing the change also failed:', ...undoErrors] : [outcome]),
      ...(stranded
        ? [`The previous copy is in ${relative(projectRoot, backupDir)}. Move it back to ${VENDOR_DIR}/${shortName}/, replacing what is there.`]
        : []),
      ...(installing ? ['Run `npm install` to re-link node_modules.'] : []),
    ]);
  }
  removeWorkDir(workDir);
}

/** Delete a working directory. A failure is only a warning, so it can't hide the result of the run. */
function removeWorkDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Warning: could not delete ${VENDOR_DIR}/${basename(dir)}/; delete it yourself.`);
    for (const line of errorDetail(err)) console.warn(line);
  }
}

/** Run a step; on a {@link VendorizeError}, run `cleanup`, print the error and exit with code 1. */
function orExit<T>(step: () => T, cleanup?: () => void): T {
  try {
    return step();
  } catch (err) {
    cleanup?.();
    if (!(err instanceof VendorizeError)) throw err;
    for (const line of err.lines) console.error(line);
    process.exit(1);
  }
}

/**
 * Warn about working directories that an interrupted run left under vendor/:
 * a previous copy that was moved aside to `.vendorize-<id>/old/` and never put
 * back, or a download or unfinished copy that can be deleted.
 */
function reportStrandedCopies(projectRoot: string): void {
  const vendorRoot = join(projectRoot, VENDOR_DIR);
  if (!existsSync(vendorRoot)) return;
  for (const entry of readdirSync(vendorRoot)) {
    if (!entry.startsWith(WORK_DIR_PREFIX)) continue;
    const oldDir = join(vendorRoot, entry, 'old');
    if (!existsSync(oldDir)) {
      console.warn(`Warning: ${VENDOR_DIR}/${entry}/ is left over from an interrupted vendorize. Delete it if no other vendorize is running.`);
      continue;
    }
    const name = packageNameAt(oldDir);
    const target = name ? `${VENDOR_DIR}/${name.replace(/^@[^/]+\//, '')}/` : `${VENDOR_DIR}/<package>/`;
    console.warn(`Warning: ${VENDOR_DIR}/${entry}/old/ holds the previous vendorized copy${name ? ` of ${name}` : ''}, which an interrupted vendorize moved aside.`);
    console.warn(`  To keep it, move it back to ${target} (replacing the copy there). Otherwise delete ${VENDOR_DIR}/${entry}/.`);
  }
}

/** The `name` in `dir`/package.json, or undefined when it is missing or unreadable. */
function packageNameAt(dir: string): string | undefined {
  try {
    const name: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')).name;
    return typeof name === 'string' && name !== '' ? name : undefined;
  } catch {
    return undefined;
  }
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

/** The useful lines of a failed step: a child process's stderr, else the error message. */
function errorDetail(err: unknown): string[] {
  const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr ?? '') : '';
  const text = stderr.trim() || (err instanceof Error ? err.message : String(err));
  return text.split('\n').filter(line => line.trim() !== '').map(line => `  ${line}`);
}

function findProjectRoot(): string {
  let dir = process.cwd();
  while (dir !== dirname(dir)) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      const content = JSON.parse(readFileSync(pkg, 'utf-8'));
      if (content.workspaces) return dir;
    }
    dir = dirname(dir);
  }
  console.error('Error: Could not find a workspace root (no package.json with "workspaces" field found).');
  console.error('Run this command from within a project that uses npm workspaces.');
  process.exit(1);
}
