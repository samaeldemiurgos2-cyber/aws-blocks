// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The data file of the mock: `.cdk-blocks/local/data/{fullId}/store.json`.
 *
 * The file has a version, so that the loader can tell a file of an earlier
 * format from a damaged file:
 *
 * ```json
 * { "version": 2, "items": [{ "_bkv_pk": "a", "_bkv_value": "hello" }] }
 * ```
 *
 * Each entry of `items` is the exact DynamoDB item (see `item.ts`).
 *
 * The loader reads three formats:
 *
 * - Version 2, above. An entry that is not an item of the store (a corrupt
 *   entry) is left out. The loader keeps a copy of the file and reports it.
 * - Version 1, the `store.json` of `KVStore` before it took over
 *   `DistributedTable`: an object of key to JSON string, or of key to
 *   `{ value, ttl }`. It has no version field. The loader converts it, and
 *   first keeps a copy of the file as it was (`store.json.bak`). The store
 *   writes `store.json` again in the current format, and `LegacyKVStore` reads
 *   the items of release 0.4.0 from that copy.
 * - The `data.json` of `DistributedTable`: an array of `[serializedKey, item]`
 *   pairs. The loader reads it only when the directory has no `store.json`,
 *   and converts it.
 *
 * A conversion puts each entry through the layout of a write (`layoutItem`):
 * the key checks, the merge of the key into the value, and the layout checks.
 * It is all or nothing. A file in any other shape, or a file with an entry
 * that does not convert, is renamed to a `.bak` file and reported once at warn
 * level. The store then starts empty. The mock does not write over a file that
 * it cannot read.
 */
import { randomBytes } from 'node:crypto';
import {
	closeSync,
	copyFileSync,
	existsSync,
	fchmodSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { isPlainObject } from './errors.js';
import {
	compareByBaseKey,
	type Item,
	isStoredItem,
	itemExpired,
	type KeyModel,
	keyOfItem,
	layoutItem,
} from './item.js';
import { RELEASE_MODEL, RELEASE_PK, RELEASE_TTL, RELEASE_VALUE } from './legacy/layout.js';
import { nowEpochSeconds } from './ttl.js';

/** The name of the data file in the mock data directory of a store. */
const FILE_NAME = 'store.json';
/** The name of the data file that `DistributedTable` wrote. */
const TABLE_FILE_NAME = 'data.json';
/** The version that this code writes. Version 1 had no version field. */
const FILE_VERSION = 2;

/** What a data file holds, once it is read. */
interface FileContent {
	items: Item[];
	/** The number of entries of a version 2 file that are not items of the store. */
	dropped: number;
	/** Whether the items come from an earlier format. */
	converted: boolean;
}

/** The result of {@link loadMockFile}. */
export interface LoadedMockFile {
	/** The live items of the store. */
	items: Item[];
	/** Whether the caller must write the file again: the load converted an earlier format, or left entries out. */
	rewrite: boolean;
}

/**
 * Load the items of a store from its mock data directory. See the file comment
 * for the formats and for what happens to a file that cannot be read.
 */
export function loadMockFile(
	dir: string,
	model: KeyModel,
	log: Pick<ChildLogger, 'warn'>,
	context: Record<string, unknown>,
): LoadedMockFile {
	const storePath = join(dir, FILE_NAME);
	const tablePath = join(dir, TABLE_FILE_NAME);
	const hasStoreFile = existsSync(storePath);
	const source = hasStoreFile ? storePath : existsSync(tablePath) ? tablePath : undefined;
	if (source === undefined) return { items: [], rewrite: false };

	const content = readContent(source, hasStoreFile ? readStoreFile : readTableFile, model);
	if (!content) {
		const backup = backupPath(source);
		renameSync(source, backup);
		log.warn(
			`KVStore mock: the data file ${source} is not in a format that this version can read. ` +
				`It was renamed to ${backup}, and the store starts empty.`,
			context,
		);
		return { items: [], rewrite: false };
	}
	if (content.dropped > 0) {
		const backup = keepCopy(source);
		log.warn(
			`KVStore mock: ${content.dropped} of the entries in the data file ${source} are not items of this store. ` +
				`The store left them out. ${backup} is a copy of the file as it was.`,
			context,
		);
	}
	if (hasStoreFile && content.converted) {
		// The caller writes `store.json` again, in the current format. Keep the
		// file of the release first (see `loadReleaseFile`).
		keepCopy(source);
	}
	// Drop an item whose expiry has passed, as DynamoDB does in the background.
	// Without this the file only grows, and every write rewrites the dead rows.
	const now = nowEpochSeconds();
	return {
		items: content.items.filter((item) => !itemExpired(model, item, now)),
		rewrite: content.converted || content.dropped > 0,
	};
}

/** The environment variable that keeps the stores of the mock in memory only. */
const IN_MEMORY_ENV = 'BLOCKS_KV_MOCK_IN_MEMORY';

/**
 * Whether the mock leaves the data file as it is. A write puts the whole store
 * in the file, so its cost grows with the size of the store. A run that never
 * reads the file again (a test suite, a seed script) can turn the writes off.
 * Read on every write, so a process can change it while it runs.
 */
function inMemoryOnly(): boolean {
	const value = process.env[IN_MEMORY_ENV];
	return value === '1' || value === 'true';
}

/** Write the items of a store to its mock data directory, in the current format. */
export function saveMockFile(dir: string, items: Iterable<Item>): void {
	if (inMemoryOnly()) return;
	replaceFile(join(dir, FILE_NAME), JSON.stringify({ version: FILE_VERSION, items: [...items] }, null, 2));
}

/**
 * Replace the text of a file by a rename, so a process killed at any point
 * leaves the old file or the new one. The file keeps its permissions, and a
 * symbolic link stays a link: the file that it points to is replaced.
 */
function replaceFile(path: string, text: string): void {
	const mode = statSync(path, { throwIfNoEntry: false })?.mode;
	const target = mode === undefined ? path : realpathSync(path);
	// The dashboard lists the `*.json` files of the directory, so the name must not end in `.json`.
	const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
	// Created with the mode, so the text is never readable by more users than before. The umask can cut it.
	const fd = openSync(temp, 'wx', mode ?? 0o666);
	try {
		try {
			writeFileSync(fd, text);
			if (mode !== undefined) fchmodSync(fd, mode);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, target);
	} catch (error) {
		try {
			rmSync(temp);
		} catch {
			// The caller needs the error of the write or the rename, not this one.
		}
		throw error;
	}
}

/** Read and interpret a file. `undefined` when the file is not JSON or is not in a format that `read` knows. */
function readContent(
	path: string,
	read: (parsed: unknown, model: KeyModel) => FileContent | undefined,
	model: KeyModel,
): FileContent | undefined {
	try {
		return read(JSON.parse(readFileSync(path, 'utf8')), model);
	} catch {
		// Not JSON, or an entry of an earlier format that the layout of a write refuses.
		return undefined;
	}
}

/** Interpret a parsed `store.json`: the current format, or version 1. */
function readStoreFile(parsed: unknown, model: KeyModel): FileContent | undefined {
	if (!isPlainObject(parsed)) return undefined;
	if (parsed.version === FILE_VERSION && Array.isArray(parsed.items)) {
		const items = parsed.items.filter((entry): entry is Item => isStoredItem(model, entry));
		return { items, dropped: parsed.items.length - items.length, converted: false };
	}
	// Version 1: every entry is a JSON string, or `{ value, ttl }`. An entry of
	// any other shape throws, so a file that only looks like version 1 is not
	// converted in part.
	const items = Object.entries(parsed).map(([key, entry]) => {
		const { value, ttl } = versionOneEntry(entry);
		return layoutItem(model, key, JSON.parse(value), ttl);
	});
	return { items, dropped: 0, converted: true };
}

/** One entry of a version 1 file: the JSON text of the value, and the expiry in epoch seconds if it has one. */
function versionOneEntry(entry: unknown): { value: string; ttl: number | undefined } {
	if (typeof entry === 'string') return { value: entry, ttl: undefined };
	if (
		isPlainObject(entry) &&
		typeof entry.value === 'string' &&
		(entry.ttl === undefined || typeof entry.ttl === 'number') &&
		Object.keys(entry).every((name) => name === 'value' || name === 'ttl')
	) {
		return { value: entry.value, ttl: entry.ttl };
	}
	throw new Error('not an entry of a version 1 file');
}

/** Interpret a parsed `data.json` of `DistributedTable`: `[serializedKey, item]` pairs, for a store with a declared key. */
function readTableFile(parsed: unknown, model: KeyModel): FileContent | undefined {
	if (!Array.isArray(parsed) || !model.declared) return undefined;
	const items = parsed.map((pair) => {
		if (!Array.isArray(pair) || pair.length !== 2 || !isPlainObject(pair[1])) {
			throw new Error('not an entry of a table file');
		}
		const row = pair[1];
		return layoutItem(model, keyOfItem(model, row), row, undefined);
	});
	return { items, dropped: 0, converted: true };
}

/**
 * Keep a copy of a file beside it, and return the path of the copy. A copy
 * with the same content that an earlier load kept is that copy. A store that
 * does not write the file again (`BLOCKS_KV_MOCK_IN_MEMORY`) loads the same
 * file each time it is constructed, and must not add a copy each time.
 */
function keepCopy(source: string): string {
	const content = readFileSync(source);
	for (let n = 1; ; n++) {
		const kept = n === 1 ? `${source}.bak` : `${source}.bak.${n}`;
		if (!existsSync(kept)) break;
		if (readFileSync(kept).equals(content)) return kept;
	}
	const backup = backupPath(source);
	copyFileSync(source, backup);
	return backup;
}

/** A name for a file to set aside: `<path>.bak`, or `<path>.bak.2`, `.bak.3`, … when that name is taken. */
function backupPath(path: string): string {
	let name = `${path}.bak`;
	for (let n = 2; existsSync(name); n++) name = `${path}.bak.${n}`;
	return name;
}

// ── The data file of a release up to 0.4.0, for `LegacyKVStore` ─────────────

/**
 * Load the data file of a store of release 0.4.0 or earlier as the items of that
 * release, `{ pk, value: <JSON text>, ttl? }`, in key order.
 *
 * The file is `store.json`, if it is a version 1 file. If a `KVStore` of this
 * release loaded the directory first, with the old line of the app unchanged,
 * `store.json` is not that file any more. The loader converted it, or it could
 * not convert it and set it aside. In both cases the file of release 0.4.0 is a
 * copy, `store.json.bak`, and this function reads the copy. What that `KVStore`
 * wrote to the converted file is not read.
 *
 * An entry is read as release 0.4.0 reads it: a JSON string, or
 * `{ value, ttl }`. Any other entry is left out. Expired items stay, so
 * `includeExpired` works.
 *
 * This function does not write. When the directory holds a data file but no file
 * of release 0.4.0, it reports that once at warn level, and the store reads as
 * empty.
 */
export function loadReleaseFile(dir: string, log: Pick<ChildLogger, 'warn'>, context: Record<string, unknown>): Item[] {
	const candidates = releaseFileCandidates(dir);
	for (const path of candidates) {
		const items = readVersionOneFile(path);
		if (items) return items.sort((a, b) => compareByBaseKey(RELEASE_MODEL, a, b));
	}
	if (candidates.length > 0) {
		log.warn(
			`KVStore mock: ${candidates[0]} is not the data file of a KVStore release up to 0.4.0, and the directory holds no copy of one. ` +
				'LegacyKVStore reads the store as empty, and leaves the files as they are.',
			context,
		);
	}
	return [];
}

/** `store.json`, and then the files that a loader set aside (`store.json.bak`, `.bak.2`, …), oldest first. Only those that exist. */
function releaseFileCandidates(dir: string): string[] {
	const storePath = join(dir, FILE_NAME);
	const paths = existsSync(storePath) ? [storePath] : [];
	for (let n = 1; ; n++) {
		const backup = n === 1 ? `${storePath}.bak` : `${storePath}.bak.${n}`;
		if (!existsSync(backup)) return paths;
		paths.push(backup);
	}
}

/** The items of a version 1 file. `undefined` when the file is not JSON, is not an object, or is a current file. */
function readVersionOneFile(path: string): Item[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
	if (!isPlainObject(parsed) || (parsed.version === FILE_VERSION && Array.isArray(parsed.items))) return undefined;
	const items: Item[] = [];
	for (const [key, entry] of Object.entries(parsed)) {
		if (typeof entry === 'string') {
			items.push(releaseItem(key, entry, undefined));
		} else if (isPlainObject(entry) && typeof entry.value === 'string') {
			items.push(releaseItem(key, entry.value, typeof entry.ttl === 'number' ? entry.ttl : undefined));
		}
	}
	return items;
}

function releaseItem(key: string, value: string, ttl: number | undefined): Item {
	return ttl === undefined
		? { [RELEASE_PK]: key, [RELEASE_VALUE]: value }
		: { [RELEASE_PK]: key, [RELEASE_VALUE]: value, [RELEASE_TTL]: ttl };
}

/** Write the items of a release to the data file of the store, as a version 1 file: the format of that release. */
export function saveReleaseFile(dir: string, items: Iterable<Item>): void {
	if (inMemoryOnly()) return;
	const entries: Record<string, unknown> = {};
	for (const item of items) {
		const value = item[RELEASE_VALUE];
		entries[item[RELEASE_PK] as string] = RELEASE_TTL in item ? { value, ttl: item[RELEASE_TTL] } : value;
	}
	replaceFile(join(dir, FILE_NAME), JSON.stringify(entries, null, 2));
}
