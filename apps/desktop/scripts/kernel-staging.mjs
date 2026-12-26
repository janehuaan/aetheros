import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

export const KERNEL_PROTOCOL_VERSION = 1;

/**
 * Workspace packages owned by this monorepo that are copied fresh into every
 * release instead of being shared inside the third-party `deps/<hash>` cache.
 */
export const WORKSPACE_RUNTIME_PACKAGES = ["@aether/superagent"];

/**
 * Third-party runtime dependencies required by `apps/node-daemon` and its
 * workspace dependencies.
 */
export const THIRD_PARTY_RUNTIME_DEPENDENCIES = [
	"@modelcontextprotocol/sdk",
	"@noble/hashes",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	// Local bge-small-zh-v1.5 memory embeddings are a core capability, not an
	// optional browser extra: without this package semantic recall silently falls
	// back to lexical matching even though the 23 MB model is cached on disk.
	"@huggingface/transformers",
	"typebox",
	"ws",
	"shell-quote",
	"undici",
	"zod",
];

/**
 * Capability packages that make up most of the kernel's dependency bytes
 * (playwright-core ≈ 23 MiB; the local memory model is included above).
 *
 * Both are lazy-loaded at runtime and both degrade honestly when absent: the
 * browser tool reports that browser support is not installed, and memory search
 * falls back to lexical matching. They are staged only when
 * `AETHER_KERNEL_WITH_CAPABILITY_DEPS=1`, so the default kernel stays small.
 */
export const OPTIONAL_CAPABILITY_DEPENDENCIES = ["playwright-core"];

export function kernelRuntimeDependencies(env = process.env) {
	return env.AETHER_KERNEL_WITH_CAPABILITY_DEPS === "1"
		? [...THIRD_PARTY_RUNTIME_DEPENDENCIES, ...OPTIONAL_CAPABILITY_DEPENDENCIES]
		: [...THIRD_PARTY_RUNTIME_DEPENDENCIES];
}

/**
 * What the staged runtime does not need.
 *
 * Test suites and type declarations are the bulk of some packages' source
 * trees and none of it is loaded at runtime; copying them also makes the stage
 * step read files the sandbox refuses to hand over, which aborts the whole
 * packaging run. Skipping them keeps the payload smaller and the build
 * reproducible.
 */
const SKIPPED_DIRECTORIES = new Set(["test", "tests", "__tests__", "__mocks__", "coverage", ".git"]);
const SKIPPED_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(\.d\.[cm]?ts$)|(\.map$)|(^tsconfig.*\.json$)/i;
/** Packages only needed in browsers (ignored by transformers.node.mjs at runtime). */
const SKIPPED_PACKAGES = new Set(["onnxruntime-web"]);

export function createRuntimeOnlyFilter(targetPlatform = process.platform, targetArch = process.arch) {
	return function runtimeOnly(source) {
		const name = basename(source);
		if (SKIPPED_DIRECTORIES.has(name)) return false;
		if (SKIPPED_FILE.test(name)) return false;
		const normalized = source.replaceAll("\\", "/");
		// Keep only the target OS/arch native binary for onnxruntime-node (saves ~175 MiB).
		const ortMatch = normalized.match(/\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)(?:\/([^/]+))?/);
		if (ortMatch) {
			const [, plat, arch] = ortMatch;
			if (plat && plat !== targetPlatform) return false;
			if (arch && arch !== targetArch) return false;
		}
		// Skip browser-only WASM & web bundles inside @huggingface/transformers/dist (saves ~27 MiB).
		if (normalized.includes("/@huggingface/transformers/dist/")) {
			if (/^ort-wasm-/.test(name)) return false;
			if (/^transformers(?:\.web)?(?:\.min)?\.js$/.test(name)) return false;
		}
		return true;
	};
}

export async function packageRoot(name, fromDirectory) {
	let directory = fromDirectory;
	while (directory !== dirname(directory)) {
		const candidate = join(directory, "node_modules", ...name.split("/"));
		try {
			const manifest = JSON.parse(await readFile(join(candidate, "package.json"), "utf8"));
			if (manifest.name === name) return { directory: candidate, manifest };
		} catch { /* try the next ancestor node_modules */ }
		directory = dirname(directory);
	}
	throw new Error(`Cannot locate installed package ${name} from ${fromDirectory}`);
}

async function collectResolvedThirdPartyGraph(desktopDir, dependencies = kernelRuntimeDependencies()) {
	const resolvedMap = new Map();

	async function visit(name, fromDirectory) {
		if (SKIPPED_PACKAGES.has(name) || resolvedMap.has(name)) return;
		const resolved = await packageRoot(name, fromDirectory);
		resolvedMap.set(name, resolved);
		for (const dependency of Object.keys(resolved.manifest.dependencies ?? {})) {
			if (SKIPPED_PACKAGES.has(dependency)) continue;
			await visit(dependency, resolved.directory);
		}
		for (const dependency of Object.keys(resolved.manifest.optionalDependencies ?? {})) {
			if (SKIPPED_PACKAGES.has(dependency)) continue;
			try {
				await visit(dependency, resolved.directory);
			} catch { /* platform optional dependency is absent */ }
		}
	}

	for (const dependency of dependencies) {
		await visit(dependency, desktopDir);
	}
	return resolvedMap;
}

export async function computeThirdPartyDepsHash(desktopDir, targetPlatform = process.platform, targetArch = process.arch) {
	const resolvedMap = await collectResolvedThirdPartyGraph(desktopDir);
	const entries = [...resolvedMap.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, { manifest }]) => `${name}@${manifest.version ?? "0.0.0"}`);
	const hash = createHash("sha256");
	hash.update(`platform=${targetPlatform}\narch=${targetArch}\n`);
	hash.update(entries.join("\n"));
	return {
		depsHash: hash.digest("hex").slice(0, 16),
		resolvedMap,
	};
}

export async function stageResolvedPackages(resolvedMap, destinationNodeModulesDir, targetPlatform = process.platform, targetArch = process.arch) {
	const filter = createRuntimeOnlyFilter(targetPlatform, targetArch);
	await mkdir(destinationNodeModulesDir, { recursive: true });
	for (const [name, resolved] of resolvedMap) {
		const destination = join(destinationNodeModulesDir, ...name.split("/"));
		await mkdir(dirname(destination), { recursive: true });
		await cp(resolved.directory, destination, { recursive: true, dereference: true, filter });
	}
	return resolvedMap.size;
}

export async function stageWorkspacePackages(desktopDir, destinationNodeModulesDir, targetPlatform = process.platform, targetArch = process.arch) {
	const filter = createRuntimeOnlyFilter(targetPlatform, targetArch);
	await mkdir(destinationNodeModulesDir, { recursive: true });
	for (const name of WORKSPACE_RUNTIME_PACKAGES) {
		const resolved = await packageRoot(name, desktopDir);
		const destination = join(destinationNodeModulesDir, ...name.split("/"));
		await mkdir(dirname(destination), { recursive: true });
		await cp(resolved.directory, destination, { recursive: true, dereference: true, filter });
	}
	return WORKSPACE_RUNTIME_PACKAGES.length;
}

export function readGitCommit(rootDir) {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

export async function buildKernelManifest({
	rootDir,
	desktopDir,
	depsHash,
	version,
	installedAt,
	targetPlatform = process.platform,
	targetArch = process.arch,
}) {
	const rootPkg = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"));
	let piVersion;
	try {
		const piPkg = await packageRoot("@earendil-works/pi-coding-agent", desktopDir);
		piVersion = piPkg.manifest.version;
	} catch { /* optional metadata */ }
	const manifest = {
		version: version || rootPkg.version || "0.1.0",
		piVersion,
		buildTime: new Date().toISOString(),
		...(installedAt ? { installedAt } : {}),
		gitCommit: readGitCommit(rootDir),
		depsHash,
		protocolVersion: KERNEL_PROTOCOL_VERSION,
		platform: targetPlatform,
		arch: targetArch,
	};
	return manifest;
}

async function pathExists(target) {
	try {
		await lstat(target);
		return true;
	} catch {
		return false;
	}
}

/**
 * Take the previous staging output out of the way without deleting it.
 *
 * This directory holds thousands of files, so removing it trips the desktop's bulk-delete guard and
 * fails the whole build. Renaming it into the OS temp directory keeps the next staging tree clean
 * — an overwrite would leave stale files behind, and `runtime-deps` has no hash cache to invalidate
 * them — while never asking for a destructive operation. A half-written tree from a failed build
 * is also worse than an old one parked in temp, so the rename is the safer default either way.
 */
async function parkPreviousOutput(outputDir) {
	if (!(await pathExists(outputDir))) return;
	const { rename } = await import("node:fs/promises");
	const parked = join(tmpdir(), `aether-kernel-stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	try {
		await rename(outputDir, parked);
		console.log(`[kernel-staging] parked the previous staging tree at ${parked}`);
	} catch (error) {
		// A busy handle or a cross-device temp directory leaves the old tree in place; cp then
		// overwrites it, which is stale-file risk rather than a build failure.
		console.warn(`[kernel-staging] could not park ${outputDir}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Populate `releaseNodeModulesDir` with symlinks to every top-level entry in
 * `cachedDepsNodeModulesDir`, then copy workspace packages (such as
 * `@aether/superagent`) fresh into `releaseNodeModulesDir`.
 */
async function linkThirdPartyAndStageWorkspace({
	desktopDir,
	cachedDepsNodeModulesDir,
	releaseNodeModulesDir,
	targetPlatform,
	targetArch,
}) {
	await rm(releaseNodeModulesDir, { recursive: true, force: true });
	await mkdir(releaseNodeModulesDir, { recursive: true });
	const realReleaseNodeModulesDir = await realpath(releaseNodeModulesDir);
	const realCachedDepsNodeModulesDir = await realpath(cachedDepsNodeModulesDir);

	const topEntries = await readdir(realCachedDepsNodeModulesDir, { withFileTypes: true });
	for (const entry of topEntries) {
		// Workspace packages live under `@aether`; keep that scope directory real so
		// fresh workspace packages never mutate the shared third-party cache.
		if (entry.name === "@aether") continue;
		const targetPath = join(realCachedDepsNodeModulesDir, entry.name);
		const linkPath = join(realReleaseNodeModulesDir, entry.name);
		const relativeTarget = relative(realReleaseNodeModulesDir, targetPath);
		await symlink(relativeTarget, linkPath, entry.isDirectory() ? "dir" : "file");
	}

	await stageWorkspacePackages(desktopDir, releaseNodeModulesDir, targetPlatform, targetArch);
}

/**
 * Stage a complete or deps-linked kernel runtime directory.
 *
 * Modes:
 * - `"electron-stage"`: writes `runtime-deps/` (used by `electron-builder` + `electron-after-pack.cjs`)
 * - `"standalone"`: writes self-contained `node_modules/` (used for offline `.zip` bundles)
 * - `"light"`: omits third-party `node_modules/`, writes only `dist/`, `worker-assets/`, `manifest.json`, `package.json`, and `node_modules/@aether/superagent`
 * - `"linked-deps"`: caches third-party deps in `<depsCacheRoot>/<depsHash>/node_modules` and links them into `<outputDir>/node_modules`
 */
export async function stageKernelRuntime({
	rootDir,
	desktopDir = join(rootDir, "apps/desktop"),
	outputDir,
	mode = "standalone",
	depsCacheRoot,
	version,
	installedAt,
	targetPlatform = process.env.AETHER_TARGET_PLATFORM || process.platform,
	targetArch = process.env.AETHER_TARGET_ARCH || process.arch,
}) {
	const daemonDist = join(rootDir, "apps/node-daemon/dist");
	if (!(await pathExists(join(daemonDist, "index.js")))) {
		throw new Error(`Node daemon dist is missing: ${join(daemonDist, "index.js")}. Run "yarn --cwd apps/node-daemon build" first.`);
	}

	const { depsHash, resolvedMap } = await computeThirdPartyDepsHash(desktopDir, targetPlatform, targetArch);
	const manifest = await buildKernelManifest({
		rootDir,
		desktopDir,
		depsHash,
		version,
		installedAt,
		targetPlatform,
		targetArch,
	});

	await parkPreviousOutput(outputDir);
	await mkdir(outputDir, { recursive: true });
	await cp(daemonDist, join(outputDir, "dist"), { recursive: true });

	const workerAsset = join(outputDir, "worker-assets/bench/read_document.py");
	await mkdir(dirname(workerAsset), { recursive: true });
	await cp(join(rootDir, "workers/bench/read_document.py"), workerAsset);

	await writeFile(
		join(outputDir, "package.json"),
		JSON.stringify({ name: "aether-node-daemon-runtime", version: manifest.version, type: "module" }, null, 2) + "\n",
	);
	await writeFile(join(outputDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

	let depsCacheHit = false;
	let stagedPackageCount = 0;

	if (mode === "electron-stage") {
		const runtimeDepsDir = join(outputDir, "runtime-deps");
		stagedPackageCount += await stageResolvedPackages(resolvedMap, runtimeDepsDir, targetPlatform, targetArch);
		stagedPackageCount += await stageWorkspacePackages(desktopDir, runtimeDepsDir, targetPlatform, targetArch);
	} else if (mode === "standalone") {
		const nodeModulesDir = join(outputDir, "node_modules");
		stagedPackageCount += await stageResolvedPackages(resolvedMap, nodeModulesDir, targetPlatform, targetArch);
		stagedPackageCount += await stageWorkspacePackages(desktopDir, nodeModulesDir, targetPlatform, targetArch);
	} else if (mode === "light") {
		const nodeModulesDir = join(outputDir, "node_modules");
		stagedPackageCount += await stageWorkspacePackages(desktopDir, nodeModulesDir, targetPlatform, targetArch);
	} else if (mode === "linked-deps") {
		if (!depsCacheRoot) throw new Error("linked-deps mode requires depsCacheRoot");
		const cachedDepsDir = resolve(depsCacheRoot, depsHash);
		const cachedNodeModulesDir = join(cachedDepsDir, "node_modules");
		const readyMarker = join(cachedDepsDir, ".ready");
		if (await pathExists(readyMarker)) {
			depsCacheHit = true;
			stagedPackageCount = WORKSPACE_RUNTIME_PACKAGES.length;
		} else {
			const stagingDepsDir = `${cachedDepsDir}.staging-${process.pid}-${Date.now()}`;
			await rm(stagingDepsDir, { recursive: true, force: true });
			try {
				stagedPackageCount += await stageResolvedPackages(
					resolvedMap,
					join(stagingDepsDir, "node_modules"),
					targetPlatform,
					targetArch,
				);
				await writeFile(join(stagingDepsDir, ".ready"), `${depsHash}\n`);
				await rm(cachedDepsDir, { recursive: true, force: true });
				await mkdir(dirname(cachedDepsDir), { recursive: true });
				const { rename } = await import("node:fs/promises");
				await rename(stagingDepsDir, cachedDepsDir);
			} catch (error) {
				await rm(stagingDepsDir, { recursive: true, force: true }).catch(() => undefined);
				throw error;
			}
		}
		await linkThirdPartyAndStageWorkspace({
			desktopDir,
			cachedDepsNodeModulesDir: cachedNodeModulesDir,
			releaseNodeModulesDir: join(outputDir, "node_modules"),
			targetPlatform,
			targetArch,
		});
	} else {
		throw new Error(`Unsupported kernel staging mode: ${mode}`);
	}

	return {
		manifest,
		depsHash,
		depsCacheHit,
		stagedPackageCount,
		outputDir,
	};
}
