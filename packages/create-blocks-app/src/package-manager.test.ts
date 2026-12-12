// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  detectPackageManager,
  ensurePnpmWorkspaceMember,
  fromUserAgent,
  installCommand,
  isPnpmWorkspaceMember,
  nearestPnpmWorkspaceFile,
  planPnpmWorkspaceEdit,
  readPnpmPackages,
  runCommand,
} from './package-manager.js';

const roots: string[] = [];
async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cba-pm-'));
  roots.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return dir;
}
after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

describe('detectPackageManager', () => {
  it('reads the packageManager field before any lockfile', async () => {
    const dir = await project({ 'package.json': '{"packageManager":"pnpm@9.1.0+sha512.abc"}', 'yarn.lock': '' });
    assert.equal(await detectPackageManager([dir], undefined), 'pnpm');
  });

  it('finds each manager by its lockfile', async () => {
    for (const [file, pm] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']]) {
      const dir = await project({ 'package.json': '{}', [file]: '' });
      assert.equal(await detectPackageManager([dir], 'pnpm/9 npm/? node/v22'), pm, file);
    }
  });

  it('reads the folders it is given in order, the app before its workspace root', async () => {
    const root = await project({ 'package.json': '{}', 'pnpm-lock.yaml': '', 'apps/web/package.json': '{"packageManager":"yarn@4.1.0"}' });
    assert.equal(await detectPackageManager([join(root, 'apps', 'web'), root], undefined), 'yarn');
    assert.equal(await detectPackageManager([join(root, 'apps'), root], undefined), 'pnpm');
  });

  it('does not read a folder it is not given, such as a parent with a stray lockfile', async () => {
    const parent = await project({ 'package-lock.json': '', 'projects/app/package.json': '{}' });
    assert.equal(await detectPackageManager([join(parent, 'projects', 'app')], 'pnpm/10.0.0 npm/? node/v22'), 'pnpm');
  });

  it('falls back to the manager that ran the CLI, then npm', async () => {
    const dir = await project({ 'package.json': '{}' });
    assert.equal(await detectPackageManager([dir], 'yarn/4.1.0 npm/? node/v22.1.0 darwin arm64'), 'yarn');
    assert.equal(await detectPackageManager([dir], undefined), 'npm');
    assert.equal(await detectPackageManager([dir], 'something-else/1.0'), 'npm');
  });

  it('ignores an unknown packageManager value', async () => {
    const dir = await project({ 'package.json': '{"packageManager":"deno@2"}', 'pnpm-lock.yaml': '' });
    assert.equal(await detectPackageManager([dir], undefined), 'pnpm');
  });
});

describe('commands', () => {
  it('builds install and run commands', () => {
    assert.equal(installCommand('pnpm'), 'pnpm install');
    assert.equal(runCommand('npm', 'dev'), 'npm run dev');
    assert.equal(runCommand('pnpm', 'dev'), 'pnpm run dev');
    assert.equal(runCommand('yarn', 'dev'), 'yarn dev');
    assert.equal(runCommand('bun', 'dev'), 'bun run dev');
  });

  it('reads the launching manager from the user agent', () => {
    assert.equal(fromUserAgent('bun/1.1.0 npm/? node/v22'), 'bun');
    assert.equal(fromUserAgent(undefined), undefined);
  });
});

describe('pnpm-workspace.yaml', () => {
  it('reads block lists with quotes and comments', () => {
    const yaml = "packages:\n  # apps\n  - 'apps/*'\n  - \"libs/*\" # shared\n  - tools/cli\ncatalog:\n  a: 1\n";
    assert.deepEqual(readPnpmPackages(yaml), { kind: 'list', entries: ['apps/*', 'libs/*', 'tools/cli'] });
  });

  it('reads an unindented block list, which YAML and pnpm accept', () => {
    assert.deepEqual(readPnpmPackages("packages:\n- 'apps/*'\n# tools\n- tools/cli\ncatalog:\n  a: 1\n"), { kind: 'list', entries: ['apps/*', 'tools/cli'] });
  });

  it('ends the list at an item with another indent, and rejects an item it cannot read', () => {
    assert.deepEqual(readPnpmPackages("packages:\n  - 'apps/*'\n- 'libs/*'\n"), { kind: 'list', entries: ['apps/*'] });
    assert.deepEqual(readPnpmPackages('packages:\n  - # empty\n'), { kind: 'unsupported' });
  });

  it('tells a settings-only file from a packages entry it cannot read', () => {
    assert.deepEqual(readPnpmPackages('onlyBuiltDependencies:\n  - esbuild\n'), { kind: 'missing' });
    assert.deepEqual(readPnpmPackages(''), { kind: 'missing' });
    assert.deepEqual(readPnpmPackages("packages: ['a', 'b']\n"), { kind: 'unsupported' });
    assert.deepEqual(readPnpmPackages('"packages":\n  - a\n'), { kind: 'unsupported' });
  });

  it('applies globs and exclusions', () => {
    assert.equal(isPnpmWorkspaceMember(['apps/*'], 'apps/web'), true);
    assert.equal(isPnpmWorkspaceMember(['apps/*'], 'apps/web/cdk-blocks'), false);
    assert.equal(isPnpmWorkspaceMember(['apps/**', '!apps/web/**'], 'apps/web/cdk-blocks'), false);
    assert.equal(isPnpmWorkspaceMember(['./cdk-blocks/'], 'cdk-blocks'), true);
  });

  it('plans each edit without writing', () => {
    assert.equal(planPnpmWorkspaceEdit(undefined, 'cdk-blocks'), 'create');
    assert.equal(planPnpmWorkspaceEdit('onlyBuiltDependencies:\n  - esbuild\n', 'cdk-blocks'), 'add-packages');
    assert.equal(planPnpmWorkspaceEdit("packages:\n  - 'apps/*'\n", 'cdk-blocks'), 'add');
    assert.equal(planPnpmWorkspaceEdit("packages:\n  - '**'\n", 'cdk-blocks'), 'already-member');
    assert.equal(planPnpmWorkspaceEdit("packages: ['apps/*']\n", 'cdk-blocks'), 'unsupported');
  });

  it('finds the nearest file from a folder up', async () => {
    const root = await project({ 'pnpm-workspace.yaml': 'a', 'apps/web/pnpm-workspace.yaml': 'b', 'apps/api/package.json': '{}' });
    assert.deepEqual(await nearestPnpmWorkspaceFile(join(root, 'apps', 'web')), { root: join(root, 'apps', 'web'), yaml: 'b' });
    assert.deepEqual(await nearestPnpmWorkspaceFile(join(root, 'apps', 'api')), { root, yaml: 'a' });
  });

  it('creates the file when the project has none', async () => {
    const dir = await project({});
    assert.equal(await ensurePnpmWorkspaceMember(dir, 'cdk-blocks'), 'create');
    assert.equal(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8'), "packages:\n  - 'cdk-blocks'\n");
  });

  it('appends to an existing list and keeps everything else', async () => {
    const original = "packages:\n  - 'apps/*'\n\ncatalog:\n  react: ^19\n";
    const dir = await project({ 'pnpm-workspace.yaml': original });
    assert.equal(await ensurePnpmWorkspaceMember(dir, 'apps/web/cdk-blocks'), 'add');
    assert.equal(
      await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8'),
      "packages:\n  - 'apps/*'\n  - 'apps/web/cdk-blocks'\n\ncatalog:\n  react: ^19\n",
    );
  });

  it('appends to an unindented list at its own indent', async () => {
    const dir = await project({ 'pnpm-workspace.yaml': "packages:\n- 'apps/*'\ncatalog:\n  react: ^19\n" });
    assert.equal(await ensurePnpmWorkspaceMember(dir, 'cdk-blocks'), 'add');
    const yaml = await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8');
    assert.equal(yaml, "packages:\n- 'apps/*'\n- 'cdk-blocks'\ncatalog:\n  react: ^19\n");
    assert.deepEqual(readPnpmPackages(yaml), { kind: 'list', entries: ['apps/*', 'cdk-blocks'] });
  });

  it('adds a packages list to a settings-only file, keeping its settings and line endings', async () => {
    const dir = await project({ 'pnpm-workspace.yaml': 'onlyBuiltDependencies:\r\n  - esbuild' });
    assert.equal(await ensurePnpmWorkspaceMember(dir, 'cdk-blocks'), 'add-packages');
    assert.equal(
      await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8'),
      "onlyBuiltDependencies:\r\n  - esbuild\r\npackages:\r\n  - 'cdk-blocks'\r\n",
    );
    assert.deepEqual(readPnpmPackages(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')), { kind: 'list', entries: ['cdk-blocks'] });
  });

  it('writes nothing when the folder is covered or the packages entry is unsupported', async () => {
    const covered = await project({ 'pnpm-workspace.yaml': "packages:\n  - '**'\n" });
    assert.equal(await ensurePnpmWorkspaceMember(covered, 'cdk-blocks'), 'already-member');
    const inline = await project({ 'pnpm-workspace.yaml': "packages: ['apps/*']\n" });
    assert.equal(await ensurePnpmWorkspaceMember(inline, 'cdk-blocks'), 'unsupported');
    assert.equal(await readFile(join(inline, 'pnpm-workspace.yaml'), 'utf-8'), "packages: ['apps/*']\n");
  });
});
