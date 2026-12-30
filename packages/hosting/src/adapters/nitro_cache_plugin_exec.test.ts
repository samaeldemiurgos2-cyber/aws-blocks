// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Executes the GENERATED cache plugin (NITRO_CACHE_PLUGIN_SOURCE) in a temp dir
 * whose `#imports` and `@aws-sdk/client-s3` are stubs. All plugin instances
 * share one in-memory bucket, as the servers of successive deploys do; each
 * runs from its own bundle directory.
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { NITRO_CACHE_BUILD_ID_FILE, NITRO_CACHE_PLUGIN_SOURCE } from './nitro_cache_plugin_template.js';

type Driver = {
	hasItem(key: string): Promise<boolean>;
	getItem(key: string): Promise<unknown>;
	setItem(key: string, value: unknown): Promise<void>;
	removeItem(key: string): Promise<void>;
	getKeys(base?: string): Promise<string[]>;
	clear(base?: string): Promise<void>;
};

const STUB_IMPORTS = `export const mounts = [];
export const defineNitroPlugin = (plugin) => plugin;
export const useStorage = () => ({ getMounts: () => [], mount: (base, driver) => mounts.push(driver) });
`;

// Lists at most two keys per page, so listing has to follow the continuation token.
const STUB_S3 = `const objects = new Map();
const undeletable = new Set();
const missing = (name) => Object.assign(new Error(name), { name });
const command = (run) => class { constructor(input) { this.run = () => run(input); } };
module.exports = {
  objects,
  undeletable,
  S3Client: class { async send(cmd) { return cmd.run(); } },
  HeadObjectCommand: command(({ Key }) => { if (!objects.has(Key)) throw missing('NotFound'); return {}; }),
  GetObjectCommand: command(({ Key }) => {
    if (!objects.has(Key)) throw missing('NoSuchKey');
    return { Body: { transformToString: async () => objects.get(Key) } };
  }),
  PutObjectCommand: command(({ Key, Body }) => { objects.set(Key, Body); }),
  DeleteObjectCommand: command(({ Key }) => { objects.delete(Key); }),
  DeleteObjectsCommand: command(({ Delete }) => {
    const Errors = [];
    for (const { Key } of Delete.Objects) {
      if (undeletable.has(Key)) Errors.push({ Key, Code: 'SlowDown' });
      else objects.delete(Key);
    }
    return Errors.length > 0 ? { Errors } : {};
  }),
  ListObjectsV2Command: command(({ Prefix = '', ContinuationToken = '' }) => {
    const rest = [...objects.keys()].sort().filter((key) => key.startsWith(Prefix) && key > ContinuationToken);
    const page = rest.slice(0, 2);
    return { Contents: page.map((Key) => ({ Key })), IsTruncated: rest.length > 2, NextContinuationToken: page.at(-1) };
  }),
};
`;

const ENV = ['HOSTING_NITRO_CACHE_BUCKET', 'HOSTING_NITRO_CACHE_REGION', 'LAMBDA_TASK_ROOT'] as const;

void describe('Nitro S3 cache plugin (executed)', () => {
	let dir: string;
	let objects: Map<string, string>;
	let undeletable: Set<string>;
	let mounts: Driver[];
	let instance = 0;

	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-nitro-cache-exec-'));
		const s3Dir = path.join(dir, 'node_modules', '@aws-sdk', 'client-s3');
		fs.mkdirSync(s3Dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ imports: { '#imports': './imports.mjs' } }));
		fs.writeFileSync(path.join(dir, 'imports.mjs'), STUB_IMPORTS);
		fs.writeFileSync(path.join(dir, 'plugin.mjs'), NITRO_CACHE_PLUGIN_SOURCE);
		fs.writeFileSync(path.join(s3Dir, 'index.js'), STUB_S3);
		({ mounts } = await import(pathToFileURL(path.join(dir, 'imports.mjs')).href));
		({ objects, undeletable } = (await import(pathToFileURL(path.join(s3Dir, 'index.js')).href)).default);
	});

	beforeEach(() => {
		objects.clear();
		undeletable.clear();
		mounts.length = 0;
	});

	after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Start a server whose bundle holds `buildId`; returns the driver it mounted, if any.
	 * A Lambda finds its bundle through LAMBDA_TASK_ROOT, a Web Function through its working directory;
	 * `taskRoot` is the LAMBDA_TASK_ROOT a Web Function sees.
	 */
	const startServer = async (
		buildId: string | undefined,
		host: 'lambda' | 'web-function' = 'lambda',
		taskRoot?: string,
	): Promise<Driver | undefined> => {
		const bundle = fs.mkdtempSync(path.join(dir, 'bundle-'));
		if (buildId !== undefined) fs.writeFileSync(path.join(bundle, NITRO_CACHE_BUILD_ID_FILE), buildId);
		const cwd = process.cwd();
		const saved = ENV.map((name) => process.env[name]);
		process.env.HOSTING_NITRO_CACHE_BUCKET = 'cache-bucket';
		process.env.HOSTING_NITRO_CACHE_REGION = 'us-east-1';
		if (host === 'lambda') {
			process.env.LAMBDA_TASK_ROOT = bundle;
		} else {
			if (taskRoot === undefined) delete process.env.LAMBDA_TASK_ROOT;
			else process.env.LAMBDA_TASK_ROOT = taskRoot;
			process.chdir(bundle);
		}
		try {
			// The plugin reads its environment when the module loads.
			const plugin = await import(`${pathToFileURL(path.join(dir, 'plugin.mjs')).href}?server=${instance++}`);
			plugin.default({});
			return mounts.at(-1);
		} finally {
			process.chdir(cwd);
			ENV.forEach((name, i) => {
				if (saved[i] === undefined) delete process.env[name];
				else process.env[name] = saved[i];
			});
		}
	};

	const startBuild = async (buildId: string): Promise<Driver> => {
		const driver = await startServer(buildId);
		assert.ok(driver, 'the plugin mounts its S3 driver');
		return driver;
	};

	void it('a build does not see, or remove, the entries of another build', async () => {
		// One id is a prefix of the other.
		const oldBuild = await startBuild('b1');
		const newBuild = await startBuild('b12');
		await oldBuild.setItem('nitro:routes:_:index.json', { value: 'old' });

		assert.strictEqual(await newBuild.hasItem('nitro:routes:_:index.json'), false);
		assert.strictEqual(await newBuild.getItem('nitro:routes:_:index.json'), null);

		await newBuild.setItem('nitro:routes:_:index.json', { value: 'new' });
		assert.deepStrictEqual(await oldBuild.getItem('nitro:routes:_:index.json'), { value: 'old' });
		assert.deepStrictEqual(await newBuild.getItem('nitro:routes:_:index.json'), { value: 'new' });

		await newBuild.removeItem('nitro:routes:_:index.json');
		assert.strictEqual(await newBuild.hasItem('nitro:routes:_:index.json'), false);
		assert.strictEqual(await oldBuild.hasItem('nitro:routes:_:index.json'), true);
	});

	void it("getKeys lists the current build's keys, as they were set", async () => {
		const oldBuild = await startBuild('b1');
		const newBuild = await startBuild('b12');
		await oldBuild.setItem('nitro:routes:old.json', 1);
		await newBuild.setItem('nitro:functions:f.json', 1);
		await newBuild.setItem('nitro:routes:a.json', 1);
		await newBuild.setItem('nitro:routes:b.json', 1);

		assert.deepStrictEqual(await newBuild.getKeys(), [
			'nitro:functions:f.json',
			'nitro:routes:a.json',
			'nitro:routes:b.json',
		]);
		assert.deepStrictEqual(await newBuild.getKeys('nitro:routes'), ['nitro:routes:a.json', 'nitro:routes:b.json']);
		assert.deepStrictEqual(await oldBuild.getKeys(), ['nitro:routes:old.json']);
	});

	void it("clear removes only the current build's entries", async () => {
		const oldBuild = await startBuild('b1');
		const newBuild = await startBuild('b12');
		await oldBuild.setItem('nitro:routes:a.json', 1);
		await newBuild.setItem('nitro:functions:f.json', 1);
		await newBuild.setItem('nitro:routes:a.json', 1);
		await newBuild.setItem('nitro:routes:b.json', 1);

		await newBuild.clear('nitro:routes');
		assert.deepStrictEqual(await newBuild.getKeys(), ['nitro:functions:f.json']);
		// unstorage, behind `useStorage('cache').clear()`, calls the driver's `clear` without `this`.
		const { clear } = newBuild;
		await clear();
		assert.deepStrictEqual(await newBuild.getKeys(), []);
		assert.deepStrictEqual(await oldBuild.getKeys(), ['nitro:routes:a.json']);
	});

	void it('clear rejects when S3 reports keys it could not delete', async () => {
		const driver = await startBuild('b1');
		await driver.setItem('nitro:routes:a.json', 1);
		await driver.setItem('nitro:routes:b.json', 1);
		undeletable.add('b1/nitro/routes/a.json');

		await assert.rejects(driver.clear(), /1 of 2 .*SlowDown/);
		assert.deepStrictEqual(await driver.getKeys(), ['nitro:routes:a.json']);
	});

	void it('reads the build id from the working directory on a Web Function', async () => {
		const driver = await startServer('b1', 'web-function');
		await driver?.setItem('nitro:routes:a.json', 1);
		assert.deepStrictEqual([...objects.keys()], ['b1/nitro/routes/a.json']);
	});

	void it('reads the build id from the working directory when LAMBDA_TASK_ROOT is another directory', async () => {
		const driver = await startServer('b1', 'web-function', path.join(dir, 'elsewhere'));
		assert.ok(driver, 'the plugin mounts its S3 driver');
		await driver.setItem('nitro:routes:a.json', 1);
		assert.deepStrictEqual([...objects.keys()], ['b1/nitro/routes/a.json']);
	});

	void it('does not mount the shared cache without a build id', async () => {
		assert.strictEqual(await startServer(undefined), undefined);
	});
});
