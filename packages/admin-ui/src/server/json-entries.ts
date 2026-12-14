// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Same helper as `setJsonObjectEntry` in `@aws-cdk-blocks/core/bb-utils`. The dashboard does
// not depend on core, so it keeps its own copy. Change both together.

/**
 * Set one top-level entry of a JSON object document and leave every other entry's text
 * exactly as it was.
 *
 * Parsing a settings file and writing it back re-encodes every entry, and that changes
 * values the caller never touched: `-0` becomes `0`, `1e400` becomes `null` and an integer
 * above 2^53 loses its low digits. Here only the edited entry is encoded. The result is laid
 * out with `indent` spaces, one entry per line, as `JSON.stringify(obj, null, indent)` does.
 *
 * Passing `undefined` as the value removes the entry.
 *
 * Returns `null` when `text` is not a JSON object, so the caller can start a new document.
 */
export function setJsonObjectEntry(text: string, key: string, value: unknown, indent = 2): string | null {
	try {
		const doc: unknown = JSON.parse(text);
		if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null;
	} catch {
		return null;
	}
	const entries = splitObjectEntries(text);
	const pad = ' '.repeat(indent);
	// Encode the value as a property of an object, as stringifying the whole document does,
	// so a `toJSON(key)` method receives the entry's key rather than `''`. The text comes
	// out already indented for its place in the document. An entry `JSON.stringify` leaves
	// out (an `undefined` value, or a `toJSON` that returns `undefined`) is removed.
	const encoded = splitObjectEntries(JSON.stringify({ [key]: value }, null, indent)).get(key);
	if (encoded === undefined) {
		entries.delete(key);
	} else {
		entries.set(key, encoded);
	}
	if (entries.size === 0) return '{}';
	const body = [...entries].map(([k, raw]) => `${pad}${JSON.stringify(k)}: ${raw}`).join(',\n');
	return `{\n${body}\n}`;
}

/** Map each top-level key of a valid JSON object text to the raw text of its value. */
function splitObjectEntries(text: string): Map<string, string> {
	const entries = new Map<string, string>();
	let i = text.indexOf('{') + 1;
	const skipSpace = (): void => {
		while (i < text.length && /\s/.test(text[i] as string)) i++;
	};
	const readString = (): string => {
		const start = i;
		i++; // opening quote
		while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
		i++; // closing quote
		return text.slice(start, i);
	};
	for (;;) {
		skipSpace();
		if (text[i] === '}') break;
		if (text[i] === ',') {
			i++;
			continue;
		}
		const key = JSON.parse(readString()) as string;
		skipSpace();
		i++; // colon
		skipSpace();
		const start = i;
		const first = text[i];
		if (first === '"') {
			readString();
		} else if (first === '{' || first === '[') {
			let depth = 0;
			do {
				const c = text[i];
				if (c === '"') {
					readString();
					continue;
				}
				if (c === '{' || c === '[') depth++;
				else if (c === '}' || c === ']') depth--;
				i++;
			} while (depth > 0);
		} else {
			while (i < text.length && !/[\s,}]/.test(text[i] as string)) i++;
		}
		// A repeated key keeps its first position and takes the last value, as JSON.parse does.
		entries.set(key, text.slice(start, i));
	}
	return entries;
}
