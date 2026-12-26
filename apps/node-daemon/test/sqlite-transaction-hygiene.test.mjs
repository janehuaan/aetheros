import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(directory) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.isFile() && path.endsWith(".ts") ? [path] : [];
	});
}

function withoutLineComments(text) {
	return text.split("\n").map((line) => {
		const comment = line.indexOf("//");
		return comment >= 0 ? line.slice(0, comment) : line;
	}).join("\n");
}

test("no SQLite write transaction spans an await", () => {
	const offenders = [];
	for (const file of sourceFiles(sourceRoot)) {
		const text = withoutLineComments(readFileSync(file, "utf8"));
		const begin = /BEGIN IMMEDIATE/g;
		for (let match = begin.exec(text); match; match = begin.exec(text)) {
			const rest = text.slice(match.index);
			const end = rest.search(/\b(COMMIT|ROLLBACK)\b/);
			const block = rest.slice(0, end < 0 ? rest.length : end);
			if (/\bawait\b/.test(block)) {
				const line = text.slice(0, match.index).split("\n").length;
				offenders.push(`${file}:${line}`);
			}
		}
	}
	assert.deepEqual(offenders, [], "A synchronous SQLite transaction must never hold a lock across an await");
});
