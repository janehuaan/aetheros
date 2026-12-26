/**
 * Sync the marketplace catalog versions with the registry that actually
 * serves them.
 *
 * `apps/desktop/web/marketplace.ts` is hand-maintained, so its `version`
 * fields drift away from reality and a card can advertise a release that
 * never shipped (or a package that no longer exists). This script reads the
 * real version for every `npm:` entry and rewrites **only** that entry's
 * `version:` line: `source:` is the install/uninstall handle, so it is never
 * touched here.
 *
 * `git:` entries are pinned to a commit, so the version a user gets is the
 * one in the package.json at that commit, not the newest release; those are
 * verified and corrected against the pinned sha.
 *
 *   node scripts/sync-marketplace-npm.mjs           # rewrite drifted versions
 *   node scripts/sync-marketplace-npm.mjs --check   # report only, exit 1 on drift
 */

import { readFile, writeFile } from "node:fs/promises";

const CATALOG = new URL("../apps/desktop/web/marketplace.ts", import.meta.url);
const CHECK_ONLY = process.argv.includes("--check");
const CONCURRENCY = 6;
const REGISTRY = "https://registry.npmjs.org";
const USER_AGENT = "AetherOS-Marketplace-Sync/1.0";

/**
 * Entries whose registry handle is known to be dead but are kept in the
 * catalog on purpose. Listed explicitly so a *new* dead handle still fails the
 * check instead of being lost in permanent noise.
 */
const KNOWN_UNRESOLVABLE = new Map([
	["jlcmcp", "upstream package was unpublished; only a third-party republish exists"],
	["@glama/mcp-inspector", "never published to npm; Glama's inspector is a web service"],
	[
		"mcp-server-chroma",
		"source installs an unpublished npm placeholder; the real server is the PyPI package run via uvx (needs daemon pypi: support)",
	],
]);

/** `npm:@scope/name@1.2.3` -> the bare package name the registry knows. */
function registryName(spec) {
	const at = spec.lastIndexOf("@");
	return at > 0 ? spec.slice(0, at) : spec;
}

async function getJson(url) {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const response = await fetch(url, {
				headers: { "user-agent": USER_AGENT },
				signal: AbortSignal.timeout(15_000),
			});
			if (response.status === 404) return null;
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return await response.json();
		} catch (error) {
			if (attempt === 1) throw new Error(`${url}: ${error.message}`);
		}
	}
	return null;
}

async function settle(tasks) {
	const results = new Array(tasks.length);
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
			while (cursor < tasks.length) {
				const index = cursor++;
				results[index] = await tasks[index]();
			}
		}),
	);
	return results;
}

/**
 * The catalog is a list of object literals; `version:` precedes `source:` in
 * every one of them at the same indent. Walking back from the source line to
 * the nearest version at that indent is the whole parse: a `{` or the block's
 * closing brace in between means the shape changed and we refuse to guess.
 */
function locateVersionLine(lines, sourceLine) {
	const indent = /^(\t+)/.exec(lines[sourceLine])?.[1] ?? "";
	for (let index = sourceLine - 1; index >= 0; index--) {
		const line = lines[index];
		if (line.startsWith(`${indent}}`) || line.startsWith(`${indent}{`)) return null;
		if (line.startsWith(`${indent}version: "`)) return index;
	}
	return null;
}

function readEntries(text) {
	const lines = text.split("\n");
	const entries = [];
	for (let index = 0; index < lines.length; index++) {
		const npm = /^\t+source: "npm:([^"]+)",?$/.exec(lines[index]);
		const git = /^\t+source: "git:github\.com\/([^"@]+)@([0-9a-f]{40})",?$/.exec(lines[index]);
		if (!npm && !git) continue;
		const versionLine = locateVersionLine(lines, index);
		if (versionLine === null) {
			console.warn(`  ! ${lines[index].trim()} — no adjacent version line, skipped`);
			continue;
		}
		const name = (npm ? registryName(npm[1]) : git[1]).trim();
		const pinned = npm ? /@(\d[^/]*)$/.exec(npm[1])?.[1] ?? null : null;
		const declared = /version: "([^"]*)"/.exec(lines[versionLine])[1];
		const declaredName = npm ? /^\t+packageName: "([^"]*)"/.exec(lines[index - 2])?.[1] ?? null : null;
		entries.push({
			name,
			line: versionLine,
			indent: /^(\t+)/.exec(lines[versionLine])[1],
			declared,
			kind: npm ? "npm" : "git",
			sha: git?.[2],
			pinned,
			declaredName,
		});
	}
	return { lines, entries };
}

async function resolveNpm(entry) {
	const url = `${REGISTRY}/${encodeURIComponent(entry.name)}`;
	const manifest = await getJson(url);
	if (!manifest) return { ...entry, actual: null, problem: "not published on npm" };
	const actual = manifest["dist-tags"]?.latest ?? null;
	if (!actual) return { ...entry, actual: null, problem: "no dist-tag latest" };
	if (/-security$/.test(actual)) {
		return { ...entry, actual: null, problem: `registry left a placeholder (${actual}); package was unpublished` };
	}
	// `source` is the install handle, so a pin there is a deliberate handle:
	// flag it when it disagrees with what the registry now serves instead of
	// rewriting the handle behind the user's back.
	if (entry.pinned && entry.pinned !== actual) {
		return { ...entry, actual, problem: `source pins @${entry.pinned} but the registry serves ${actual}` };
	}
	// `packageName` is what the card tells the user it installs; if it names a
	// different package than `source`, the card and the installer disagree.
	if (entry.declaredName && entry.declaredName !== entry.name) {
		return {
			...entry,
			actual,
			problem: `packageName declares ${entry.declaredName} but source installs ${entry.name}`,
		};
	}
	return { ...entry, actual, problem: null };
}

async function resolveGit(entry) {
	const url = `https://raw.githubusercontent.com/${entry.name}/${entry.sha}/package.json`;
	const manifest = await getJson(url);
	if (!manifest?.version) return { ...entry, actual: null, problem: "no package.json at pinned commit" };
	return { ...entry, actual: manifest.version, problem: null };
}

const original = await readFile(CATALOG, "utf8");
const { lines, entries } = readEntries(original);
if (entries.length === 0) {
	console.error("No marketplace entries parsed — refusing to write anything.");
	process.exit(1);
}

const resolved = await settle(
	entries.map((entry) => () => (entry.kind === "npm" ? resolveNpm(entry) : resolveGit(entry))),
);

const drift = resolved.filter((entry) => entry.actual && !entry.problem && entry.actual !== entry.declared);
const broken = resolved.filter((entry) => entry.problem);
const known = broken.filter((entry) => KNOWN_UNRESOLVABLE.has(entry.name));
const regressions = broken.filter((entry) => !KNOWN_UNRESOLVABLE.has(entry.name));

for (const entry of drift) {
	const target = `${entry.indent}version: "${entry.actual}",`;
	lines[entry.line] = lines[entry.line].replace(/version: "[^"]*"/, `version: "${entry.actual}"`);
	console.log(`  ${entry.kind === "git" ? "sha" : "npm"}  ${entry.name}: ${entry.declared} -> ${entry.actual}   ${target.trim()}`);
}

console.log(
	`${resolved.length} entries checked: ${drift.length} drifted, ${broken.length} unresolvable${
		CHECK_ONLY ? " (check only, nothing written)" : ""
	}`,
);

for (const entry of known) {
	console.log(`  ~ ${entry.name}: ${KNOWN_UNRESOLVABLE.get(entry.name)} — kept on purpose`);
}
for (const entry of regressions) console.log(`  ! ${entry.name}: ${entry.problem}`);

if (CHECK_ONLY) process.exit(drift.length || regressions.length ? 1 : 0);

if (regressions.length) {
	// An unresolvable entry is a broken install handle, not a version to guess:
	// report it and leave the file alone rather than inventing a number.
	console.error("Refusing to commit invented versions; fix the sources above first.");
}

if (drift.length) await writeFile(CATALOG, lines.join("\n"), "utf8");
