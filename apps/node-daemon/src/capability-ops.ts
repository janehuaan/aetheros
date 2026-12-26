import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";
import { execFileBounded } from "./bounded-io.js";
import { SYSTEM_MEMORY_TOOL_INFO } from "./agent/system-tools.js";
import { MACOS_TOOL_INFOS } from "./agent/macos-tools.js";
import { describeMcpServers, mcpConfigPath } from "./mcp-config.js";

const agentDir = join(dataDir, "agent");
const skillsDir = join(agentDir, "skills");
const extensionsDir = join(agentDir, "extensions");
const npmDir = join(agentDir, "npm");
const gitPackagesDir = join(agentDir, "packages");
const customReposPath = join(agentDir, "marketplace_repos.json");

type JsonObject = Record<string, unknown>;

export type PackageContributions = {
	packageName?: string;
	version?: string;
	description?: string;
	skillDirs: string[];
	skillCount: number;
	extensionFiles: string[];
	mcpBins: Record<string, string>;
};

export type CapabilityPackage = {
	source: string;
	kind: "npm" | "git";
	name: string;
	scope: "user";
	filtered: boolean;
	enabled: boolean;
	installedPath?: string;
	version?: string;
	description?: string;
	skillCount: number;
	extensionCount: number;
	mcpBinNames: string[];
};

export type CapabilityExtension = {
	id: string;
	name: string;
	path: string;
	enabled: boolean;
	commands: string[];
	tools: string[];
	sourceInfo: { path: string; source: string; scope: "user"; origin: "package" | "top-level" };
};

export type CapabilitySkill = {
	name: string;
	title?: string;
	description: string;
	filePath: string;
	disableModelInvocation: boolean;
	enabled: boolean;
	editable: boolean;
	removable: boolean;
	sourceLabel: string;
	sourceInfo: { path: string; source: string; scope: "user" | "project" | "temporary"; origin: "package" | "top-level" };
};

export type CustomMarketplaceRepoRecord = {
	id: string;
	name: string;
	fullName: string;
	url: string;
	description: string;
	type: "mcp" | "skills" | "plugins" | "all";
	typeName: string;
	stars?: string;
	featured?: boolean;
	tags: string[];
	itemsCount?: string;
};

export type DiscoveredRepoItem = {
	id: string;
	kind: "skills" | "mcp" | "plugins";
	name: string;
	description: string;
	source: string;
	importUrl?: string;
	path: string;
	tags: string[];
};

export type FetchedMarketplaceRepo = {
	repoUrl: string;
	owner: string;
	repo: string;
	defaultBranch: string;
	description: string;
	stars: number;
	items: DiscoveredRepoItem[];
};

const object = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

async function readJsonObject(path: string): Promise<JsonObject> {
	try {
		return object(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Unable to read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function writeJsonObject(path: string, value: JsonObject): Promise<void> {
	assertNodeWritesEnabled();
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporaryPath, path);
	} catch (error) {
		await rm(temporaryPath, { force: true }).catch(() => undefined);
		throw new Error(`Unable to save ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))] : [];
}

function validateSkillId(id: string): void {
	if (!id || id === "." || id === ".." || /[\/\\\0:]/.test(id) || /[\x00-\x1f\x7f]/.test(id)) {
		throw new Error("Invalid skill id: must be a single path component");
	}
}

function sanitizeSkillId(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[._-]+|[._-]+$/g, "")
		.slice(0, 80);
	return cleaned || `skill-${randomUUID().slice(0, 8)}`;
}

async function assertDirectoryIsNotSymlink(path: string, label: string): Promise<void> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Refusing unsafe ${label}: ${path}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function parseSkillMetadata(content: string, fallbackName: string): { name: string; description: string; disableModelInvocation: boolean } {
	const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	const frontmatter = match?.[1] ?? "";
	const name = /^name:\s*(?:"([^"]*)"|'([^']*)'|([^\r\n]+))\s*$/m.exec(frontmatter);
	const description = /^description:\s*(?:"((?:\\.|[^"])*)"|'([^']*)'|([^\r\n]+))\s*$/m.exec(frontmatter);
	const disableMatch = /^disable-model-invocation:\s*(true|false)\s*$/mi.exec(frontmatter);
	const rawDescription = description?.[1] ?? description?.[2] ?? description?.[3];
	const headingMatch = !rawDescription ? /^#\s+(.+)$/m.exec(content) : null;
	return {
		name: (name?.[1] ?? name?.[2] ?? name?.[3] ?? fallbackName).trim(),
		description: rawDescription?.replace(/\\"/g, "\"").trim() || headingMatch?.[1]?.trim() || "扩展技能",
		disableModelInvocation: disableMatch?.[1]?.toLowerCase() === "true",
	};
}

/** Validate a public HTTPS URL (blocking localhost/private/link-local targets against SSRF). */
export function assertSafePublicHttpsUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error("URL 格式无效，请提供有效的 HTTPS 地址");
	}
	if (parsed.protocol !== "https:") {
		throw new Error("仅允许通过 HTTPS 协议拉取远程资源");
	}
	const host = parsed.hostname.toLowerCase();
	if (
		!host
		|| host === "localhost"
		|| host === "::1"
		|| host === "[::1]"
		|| host === "0.0.0.0"
		|| host.endsWith(".local")
		|| host.endsWith(".internal")
		|| host.endsWith(".localhost")
		|| /^127\./.test(host)
		|| /^10\./.test(host)
		|| /^192\.168\./.test(host)
		|| /^169\.254\./.test(host)
		|| /^172\.(1[6-9]|2\d|3[01])\./.test(host)
		|| /^\[?(fe80|fc|fd)/i.test(host)
	) {
		throw new Error(`拒绝访问私有或本地网络地址: ${host}`);
	}
	return parsed;
}

async function fetchBoundedText(rawUrl: string, options: { maxBytes?: number; timeoutMs?: number; accept?: string } = {}): Promise<string> {
	const url = assertSafePublicHttpsUrl(rawUrl);
	const maxBytes = options.maxBytes ?? 512 * 1024;
	const timeoutMs = options.timeoutMs ?? 12_000;
	const response = await fetch(url, {
		signal: AbortSignal.timeout(timeoutMs),
		headers: {
			"User-Agent": "AetherOS-Marketplace/1.2",
			...(options.accept ? { Accept: options.accept } : {}),
		},
	});
	if (!response.ok) {
		if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
			throw new Error("GitHub API 速率受限，请稍后再试或直接粘贴 raw SKILL.md 链接导入");
		}
		throw new Error(`远程拉取失败 (HTTP ${response.status}): ${url.hostname}${url.pathname}`);
	}
	const reader = response.body?.getReader();
	if (!reader) return (await response.text()).slice(0, maxBytes);
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error(`远程文件超过大小限制 (${Math.round(maxBytes / 1024)} KB)`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parsePackageSource(source: string):
	| { kind: "npm"; spec: string; name: string }
	| { kind: "git"; cloneUrl: string; ref?: string; dirName: string; displayName: string } {
	const trimmed = source.trim();
	if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
		throw new Error(`Invalid package source: ${source}`);
	}
	if (trimmed.startsWith("git:") || trimmed.startsWith("https://")) {
		const rawBody = trimmed.startsWith("git:") ? trimmed.slice(4) : trimmed;
		const atIndex = rawBody.lastIndexOf("@");
		let repoPart = rawBody;
		let ref: string | undefined;
		if (atIndex > 0 && !rawBody.slice(atIndex + 1).includes("/")) {
			repoPart = rawBody.slice(0, atIndex);
			ref = rawBody.slice(atIndex + 1).trim();
			if (!ref || !/^[A-Za-z0-9._/-]{1,128}$/.test(ref) || ref.startsWith("-")) {
				throw new Error(`Invalid git ref in source: ${source}`);
			}
		}
		const normalizedUrl = repoPart.startsWith("https://") ? repoPart : `https://${repoPart.replace(/^\/+/, "")}`;
		const url = assertSafePublicHttpsUrl(normalizedUrl);
		const pathSegments = url.pathname.replace(/\.git$/i, "").split("/").filter(Boolean);
		if (pathSegments.length < 2) {
			throw new Error(`Invalid git repository source: ${source}`);
		}
		const displayName = `${pathSegments[0]}/${pathSegments[1]}`;
		const cloneUrl = `https://${url.host}/${pathSegments[0]}/${pathSegments[1]}.git`;
		const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 10);
		const slug = `${pathSegments[0]}-${pathSegments[1]}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
		return { kind: "git", cloneUrl, ...(ref ? { ref } : {}), dirName: `${slug}-${hash}`, displayName };
	}

	const spec = trimmed.startsWith("npm:") ? trimmed.slice(4) : trimmed;
	if (!spec || spec.startsWith("-")) throw new Error(`Invalid npm package source: ${source}`);
	let name: string;
	if (spec.startsWith("@")) {
		const [scope, rest] = spec.split("/");
		if (!scope || !rest) throw new Error(`Invalid npm package source: ${source}`);
		name = `${scope}/${rest.split("@")[0]}`;
	} else {
		name = spec.split("@", 1)[0] ?? "";
	}
	if (!name || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) {
		throw new Error(`Invalid npm package source: ${source}`);
	}
	return { kind: "npm", spec, name };
}

/** Discover skills, Pi extensions, and MCP binaries declared inside an installed npm or git package. */
export async function discoverPackageContributions(pkgDir: string): Promise<PackageContributions> {
	const skillDirs = new Set<string>();
	const extensionFiles = new Set<string>();
	const mcpBins: Record<string, string> = {};
	let pkgName: string | undefined;
	let version: string | undefined;
	let description: string | undefined;

	const pkgJson = await readJsonObject(join(pkgDir, "package.json"));
	if (typeof pkgJson.name === "string" && pkgJson.name.trim()) pkgName = pkgJson.name.trim();
	if (typeof pkgJson.version === "string" && pkgJson.version.trim()) version = pkgJson.version.trim();
	if (typeof pkgJson.description === "string" && pkgJson.description.trim()) description = pkgJson.description.trim();

	const addSafeRelativePath = async (rel: string, kind: "skill" | "extension"): Promise<void> => {
		const candidate = resolve(pkgDir, rel);
		const realRoot = await realpath(pkgDir).catch(() => pkgDir);
		const realCandidate = await realpath(candidate).catch(() => undefined);
		if (!realCandidate || (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}/`))) return;
		const info = await stat(realCandidate).catch(() => undefined);
		if (!info) return;
		if (kind === "skill") {
			if (info.isDirectory()) skillDirs.add(realCandidate);
			else if (info.isFile() && basename(realCandidate) === "SKILL.md") skillDirs.add(dirname(realCandidate));
		} else {
			if (info.isFile() && /\.(?:[cm]?js|ts)$/.test(realCandidate)) {
				extensionFiles.add(realCandidate);
			} else if (info.isDirectory()) {
				const entries = await readdir(realCandidate, { withFileTypes: true }).catch(() => []);
				for (const entry of entries) {
					if (entry.isFile() && /\.(?:[cm]?js|ts)$/.test(entry.name)) {
						extensionFiles.add(join(realCandidate, entry.name));
					}
				}
			}
		}
	};

	const manifestSection = object(pkgJson.pi ?? pkgJson.aether);
	for (const rel of stringList(manifestSection.skills)) await addSafeRelativePath(rel, "skill");
	for (const rel of stringList(manifestSection.extensions)) await addSafeRelativePath(rel, "extension");

	// Convention-based discovery for repos/packages without explicit `pi` manifest keys
	await addSafeRelativePath("skills", "skill");
	await addSafeRelativePath("SKILL.md", "skill");
	await addSafeRelativePath("extensions", "extension");

	// Detect CLI / MCP binaries from package.json `bin`
	if (typeof pkgJson.bin === "string" && pkgJson.bin.trim()) {
		const binName = pkgName ? pkgName.split("/").at(-1)! : basename(pkgDir);
		mcpBins[binName] = resolve(pkgDir, pkgJson.bin.trim());
	} else if (pkgJson.bin && typeof pkgJson.bin === "object" && !Array.isArray(pkgJson.bin)) {
		for (const [k, v] of Object.entries(pkgJson.bin as Record<string, unknown>)) {
			if (typeof v === "string" && v.trim()) mcpBins[k] = resolve(pkgDir, v.trim());
		}
	}

	let skillCount = 0;
	const seenSkillFiles = new Set<string>();
	for (const dir of skillDirs) {
		const found = await scanSkillDir(dir);
		for (const item of found) {
			if (!seenSkillFiles.has(item.filePath)) {
				seenSkillFiles.add(item.filePath);
				skillCount += 1;
			}
		}
	}

	return {
		...(pkgName ? { packageName: pkgName } : {}),
		...(version ? { version } : {}),
		...(description ? { description } : {}),
		skillDirs: [...skillDirs],
		skillCount,
		extensionFiles: [...extensionFiles].sort(),
		mcpBins,
	};
}

async function scanSkillDir(rootDir: string, maxDepth = 2): Promise<Array<{ id: string; filePath: string; content: string }>> {
	const results: Array<{ id: string; filePath: string; content: string }> = [];
	const rootSkill = join(rootDir, "SKILL.md");
	const rootContent = await readFile(rootSkill, "utf8").catch(() => undefined);
	if (rootContent !== undefined) {
		results.push({ id: basename(rootDir), filePath: rootSkill, content: rootContent });
	}
	if (maxDepth <= 0) return results;
	const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const childDir = join(rootDir, entry.name);
		const childSkill = join(childDir, "SKILL.md");
		const childContent = await readFile(childSkill, "utf8").catch(() => undefined);
		if (childContent !== undefined) {
			results.push({ id: entry.name, filePath: childSkill, content: childContent });
		} else if (maxDepth > 1) {
			const nested = await scanSkillDir(childDir, maxDepth - 1);
			results.push(...nested);
		}
	}
	return results;
}

/** Return the set of skill names disabled by the user in `agent/settings.json`. */
export async function getDisabledSkillNames(): Promise<Set<string>> {
	const settings = await readJsonObject(join(agentDir, "settings.json"));
	return new Set(stringList(settings.disabledSkills).map((s) => s.toLowerCase()));
}

/** Return the set of disabled extension identifiers/paths in `agent/settings.json`. */
export async function getDisabledExtensionIds(): Promise<Set<string>> {
	const settings = await readJsonObject(join(agentDir, "settings.json"));
	return new Set(stringList(settings.disabledExtensions));
}

async function getDisabledPackageSources(): Promise<Set<string>> {
	const settings = await readJsonObject(join(agentDir, "settings.json"));
	return new Set(stringList(settings.disabledPackages));
}

async function resolveInstalledPackagesDetailed(): Promise<Array<{ pkg: CapabilityPackage; contributions?: PackageContributions }>> {
	const settings = await readJsonObject(join(agentDir, "settings.json"));
	const sources = stringList(settings.packages);
	const disabledPackages = await getDisabledPackageSources();
	return await Promise.all(sources.map(async (source) => {
		let parsed: ReturnType<typeof parsePackageSource> | undefined;
		try { parsed = parsePackageSource(source); } catch { parsed = undefined; }
		const kind = parsed?.kind ?? (source.startsWith("git:") || source.startsWith("https://") ? "git" : "npm");
		const name = parsed ? (parsed.kind === "npm" ? parsed.name : parsed.displayName) : source;
		const enabled = !disabledPackages.has(source);
		let installedPath: string | undefined;
		if (parsed) {
			const candidate = parsed.kind === "npm"
				? join(npmDir, "node_modules", parsed.name)
				: join(gitPackagesDir, parsed.dirName);
			try {
				const info = await lstat(candidate);
				if (info.isDirectory() && !info.isSymbolicLink()) installedPath = candidate;
			} catch { /* not installed */ }
		}
		const contributions = installedPath ? await discoverPackageContributions(installedPath).catch(() => undefined) : undefined;
		return {
			pkg: {
				source,
				kind,
				name: contributions?.packageName ?? name,
				scope: "user" as const,
				filtered: false,
				enabled,
				...(installedPath ? { installedPath } : {}),
				...(contributions?.version ? { version: contributions.version } : {}),
				...(contributions?.description ? { description: contributions.description } : {}),
				skillCount: contributions?.skillCount ?? 0,
				extensionCount: contributions?.extensionFiles.length ?? 0,
				mcpBinNames: contributions ? Object.keys(contributions.mcpBins) : [],
			},
			contributions,
		};
	}));
}

/** Return all skill directories contributed by installed and enabled npm/git packages (for Pi DefaultResourceLoader). */
export async function resolveInstalledPackageSkillDirs(): Promise<string[]> {
	const detailed = await resolveInstalledPackagesDetailed();
	const dirs = new Set<string>();
	for (const { pkg, contributions } of detailed) {
		if (!pkg.enabled || !contributions) continue;
		for (const dir of contributions.skillDirs) dirs.add(dir);
	}
	return [...dirs];
}

/** Return all enabled extension entry files contributed by installed npm/git packages (for isolated extension host). */
export async function resolveInstalledPackageExtensionEntries(): Promise<Array<{ path: string; packageSource: string; rootDir: string }>> {
	const detailed = await resolveInstalledPackagesDetailed();
	const disabledExtensions = await getDisabledExtensionIds();
	const entries: Array<{ path: string; packageSource: string; rootDir: string }> = [];
	for (const { pkg, contributions } of detailed) {
		if (!pkg.enabled || !pkg.installedPath || !contributions) continue;
		for (const extPath of contributions.extensionFiles) {
			if (disabledExtensions.has(extPath) || disabledExtensions.has(basename(extPath)) || disabledExtensions.has(`${pkg.name}:${basename(extPath)}`)) continue;
			entries.push({ path: extPath, packageSource: pkg.source, rootDir: pkg.installedPath });
		}
	}
	return entries;
}

async function listAllSkills(cwd?: string): Promise<CapabilitySkill[]> {
	const [disabledSkills, detailedPackages] = await Promise.all([
		getDisabledSkillNames(),
		resolveInstalledPackagesDetailed(),
	]);

	const skills: CapabilitySkill[] = [];
	const seenPaths = new Set<string>();

	const addFromDir = async (
		dirPath: string,
		meta: {
			scope: "user" | "project" | "temporary";
			origin: "package" | "top-level";
			sourceLabel: string;
			editable: boolean;
			removable: boolean;
			maxDepth?: number;
		},
	) => {
		const found = await scanSkillDir(dirPath, meta.maxDepth ?? 1);
		for (const item of found) {
			const canonical = await realpath(item.filePath).catch(() => item.filePath);
			if (seenPaths.has(canonical)) continue;
			seenPaths.add(canonical);
			const parsed = parseSkillMetadata(item.content, item.id);
			const skillName = item.id;
			skills.push({
				name: skillName,
				...(parsed.name && parsed.name !== skillName ? { title: parsed.name } : {}),
				description: parsed.description,
				filePath: item.filePath,
				disableModelInvocation: parsed.disableModelInvocation,
				enabled: !disabledSkills.has(skillName.toLowerCase()),
				editable: meta.editable,
				removable: meta.removable,
				sourceLabel: meta.sourceLabel,
				sourceInfo: { path: item.filePath, source: skillName, scope: meta.scope, origin: meta.origin },
			});
		}
	};

	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	// 1. Primary AetherOS user skills (`~/.aether/agent/skills/<id>/SKILL.md`)
	await addFromDir(skillsDir, { scope: "user", origin: "top-level", sourceLabel: "AetherOS 全局", editable: true, removable: true, maxDepth: 1 });

	// 2. Installed & enabled npm/git package skills
	for (const { pkg, contributions } of detailedPackages) {
		if (!pkg.enabled || !contributions) continue;
		for (const dir of contributions.skillDirs) {
			await addFromDir(dir, { scope: "user", origin: "package", sourceLabel: `插件包 · ${pkg.name}`, editable: false, removable: false, maxDepth: 2 });
		}
	}

	// 3. Memory-synthesized skills
	await addFromDir(join(dataDir, "memories", "skills"), { scope: "temporary", origin: "top-level", sourceLabel: "记忆技能", editable: false, removable: false, maxDepth: 1 });

	// 4. Shared Pi / Agent global skills
	await addFromDir(join(homedir(), ".pi", "agent", "skills"), { scope: "user", origin: "top-level", sourceLabel: "Pi 全局", editable: false, removable: false, maxDepth: 1 });
	await addFromDir(join(homedir(), ".agents", "skills"), { scope: "user", origin: "top-level", sourceLabel: "Agents 全局", editable: false, removable: false, maxDepth: 1 });

	// 5. Project workspace skills when a workspace cwd is supplied
	if (cwd?.trim()) {
		await addFromDir(join(cwd, ".pi", "skills"), { scope: "project", origin: "top-level", sourceLabel: "工作区 (.pi)", editable: false, removable: false, maxDepth: 1 });
		await addFromDir(join(cwd, ".agents", "skills"), { scope: "project", origin: "top-level", sourceLabel: "工作区 (.agents)", editable: false, removable: false, maxDepth: 1 });
	}

	return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function readExtensionCommandCatalogMap(): Promise<Map<string, string[]>> {
	const map = new Map<string, string[]>();
	const catalogPath = join(extensionsDir, ".extension-command-catalog.json");
	const raw = await readJsonObject(catalogPath);
	const list = Array.isArray(raw.extensions) ? raw.extensions : [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { file?: unknown; commands?: unknown };
		if (typeof rec.file !== "string" || !Array.isArray(rec.commands)) continue;
		const names = rec.commands
			.map((cmd) => (cmd && typeof cmd === "object" && typeof (cmd as { name?: unknown }).name === "string" ? (cmd as { name: string }).name : ""))
			.filter(Boolean);
		map.set(rec.file, names);
	}
	return map;
}

async function listExtensions(detailedPackages?: Array<{ pkg: CapabilityPackage; contributions?: PackageContributions }>): Promise<CapabilityExtension[]> {
	await assertDirectoryIsNotSymlink(extensionsDir, "extensions root");
	const [entries, disabledExtensions, commandMap, pkgs] = await Promise.all([
		readdir(extensionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		}),
		getDisabledExtensionIds(),
		readExtensionCommandCatalogMap(),
		detailedPackages ? Promise.resolve(detailedPackages) : resolveInstalledPackagesDetailed(),
	]);

	const results: CapabilityExtension[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !/\.(?:[cm]?js|ts)$/.test(entry.name)) continue;
		const filePath = join(extensionsDir, entry.name);
		const enabled = !disabledExtensions.has(filePath) && !disabledExtensions.has(entry.name);
		results.push({
			id: entry.name,
			name: entry.name.replace(/\.(?:[cm]?js|ts)$/, ""),
			path: filePath,
			enabled,
			commands: commandMap.get(entry.name) ?? [],
			tools: [],
			sourceInfo: { path: filePath, source: entry.name, scope: "user", origin: "top-level" },
		});
	}

	for (const { pkg, contributions } of pkgs) {
		if (!contributions) continue;
		for (const extPath of contributions.extensionFiles) {
			const fileName = basename(extPath);
			const enabled = pkg.enabled && !disabledExtensions.has(extPath) && !disabledExtensions.has(fileName) && !disabledExtensions.has(`${pkg.name}:${fileName}`);
			results.push({
				id: `${pkg.name}:${fileName}`,
				name: `${pkg.name}/${fileName.replace(/\.(?:[cm]?js|ts)$/, "")}`,
				path: extPath,
				enabled,
				commands: commandMap.get(fileName) ?? [],
				tools: [],
				sourceInfo: { path: extPath, source: pkg.source, scope: "user", origin: "package" },
			});
		}
	}

	return results.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read real configured skills, npm/git packages, extensions, and MCP server metadata. */
export async function getConversationCapabilities(scope?: string, cwd?: string): Promise<JsonObject> {
	const detailedPackages = await resolveInstalledPackagesDetailed();
	const [skills, extensions, mcp] = await Promise.all([
		listAllSkills(cwd),
		listExtensions(detailedPackages),
		describeMcpServers(scope),
	]);
	const packages = detailedPackages.map((item) => item.pkg);
	const tools = [
		{ name: SYSTEM_MEMORY_TOOL_INFO.name, description: SYSTEM_MEMORY_TOOL_INFO.description, active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		...MACOS_TOOL_INFOS.map((info) => ({ name: info.name, description: info.description, active: true, sourceInfo: { path: agentDir, source: "macOS OS Runtime", scope: "user" as const, origin: "top-level" as const } })),
		{ name: "grep", description: "Fast ripgrep content search respecting .gitignore", active: true, sourceInfo: { path: agentDir, source: "Pi SDK 1.6.1", scope: "user" as const, origin: "top-level" as const } },
		{ name: "find", description: "Fast fd glob file search respecting .gitignore", active: true, sourceInfo: { path: agentDir, source: "Pi SDK 1.6.1", scope: "user" as const, origin: "top-level" as const } },
		{ name: "ls", description: "List workspace directory entries", active: true, sourceInfo: { path: agentDir, source: "Pi SDK 1.6.1", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_read_file", description: "Read files inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_list_directory", description: "List directories inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_search_text", description: "Search text inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
	];
	for (const server of mcp.servers) {
		for (const name of server.toolNames) {
			tools.push({ name, description: `MCP tool from ${server.name}`, active: server.status === "connected", sourceInfo: { path: mcpConfigPath, source: `MCP ${server.name}`, scope: "user", origin: "top-level" } });
		}
	}
	return {
		skills,
		extensions,
		tools,
		packages,
		diagnostics: packages
			.filter((item) => !item.installedPath)
			.map((item) => ({ resource: "extension" as const, type: "error" as const, message: `Package is configured but not installed: ${item.source}` })),
		mcp: {
			configured: mcp.configured,
			loaded: mcp.loaded,
			packageSources: packages.map((item) => item.source),
			extensionPaths: extensions.map((item) => item.path),
			commands: extensions.flatMap((ext) => ext.commands),
			tools: mcp.servers.flatMap((server) => server.toolNames),
			servers: mcp.servers,
			diagnostics: mcp.diagnostics,
		},
	};
}

/** Read the real `SKILL.md` contents of a discovered skill (never reads arbitrary paths outside skill roots). */
export async function readSkillContent(input: { id?: string; filePath?: string; cwd?: string }): Promise<{
	id: string;
	name: string;
	description: string;
	filePath: string;
	content: string;
	editable: boolean;
	removable: boolean;
	enabled: boolean;
	sourceLabel: string;
}> {
	const allSkills = await listAllSkills(input.cwd);
	const target = (input.filePath
		? allSkills.find((skill) => skill.filePath === input.filePath)
		: undefined)
		?? (input.id
			? allSkills.find((skill) => skill.name.toLowerCase() === input.id!.trim().toLowerCase())
			: undefined);
	if (!target) {
		throw new Error(`未找到技能定义: ${input.id ?? input.filePath ?? ""}`);
	}
	const raw = await readFile(target.filePath, "utf8");
	const content = raw.length > 256 * 1024 ? `${raw.slice(0, 256 * 1024)}\n\n<!-- truncated at 256 KB -->` : raw;
	return {
		id: target.name,
		name: target.title ?? target.name,
		description: target.description,
		filePath: target.filePath,
		content,
		editable: target.editable,
		removable: target.removable,
		enabled: target.enabled,
		sourceLabel: target.sourceLabel,
	};
}

/** Enable or disable a skill by name in `agent/settings.json` (enforced by Pi DefaultResourceLoader). */
export async function setSkillEnabled(name: string, enabled: boolean, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const trimmed = name.trim();
	if (!trimmed) throw new Error("Skill name is required");
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const disabled = new Set(stringList(settings.disabledSkills));
	if (enabled) {
		for (const item of [...disabled]) {
			if (item.toLowerCase() === trimmed.toLowerCase()) disabled.delete(item);
		}
	} else {
		disabled.add(trimmed);
	}
	settings.disabledSkills = [...disabled].sort();
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities(scope, cwd);
}

/** Install or replace one user skill using the established agent/skills/<id>/SKILL.md format. */
export async function installSkill(input: { id: string; name?: string; description?: string; content?: string; scope?: string; cwd?: string }): Promise<JsonObject> {
	assertNodeWritesEnabled();
	validateSkillId(input.id);
	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	await mkdir(skillsDir, { recursive: true, mode: 0o700 });
	const targetDir = join(skillsDir, input.id);
	await assertDirectoryIsNotSymlink(targetDir, "skill directory");
	await mkdir(targetDir, { recursive: true, mode: 0o700 });
	const content = input.content ?? "";
	const formatted = content.trimStart().startsWith("---")
		? content
		: `---\nname: ${input.id}\ndescription: "${(input.description ?? "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\r?\n/g, " ")}"\n---\n\n${content || `# ${input.name || input.id}\n\n${input.description || ""}`}\n`;
	await writeFile(join(targetDir, "SKILL.md"), formatted, { encoding: "utf8", mode: 0o600 });
	return await getConversationCapabilities(input.scope, input.cwd);
}

/** Remove a user skill; return an error when no skill existed. */
export async function removeSkill(id: string, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	validateSkillId(id);
	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	const targetDir = join(skillsDir, id);
	await assertDirectoryIsNotSymlink(targetDir, "skill directory");
	try {
		await lstat(targetDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Skill not found: ${id}`);
		throw error;
	}
	await rm(targetDir, { recursive: true });
	return await getConversationCapabilities(scope, cwd);
}

function parseGitHubLocation(raw: string): { owner: string; repo: string; branch?: string; subPath?: string; isBlob?: boolean } | null {
	const trimmed = raw.trim();
	const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
	if (shorthand) return { owner: shorthand[1]!, repo: shorthand[2]!.replace(/\.git$/i, "") };
	let url: URL;
	try { url = assertSafePublicHttpsUrl(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`); }
	catch { return null; }
	if (url.hostname.toLowerCase() !== "github.com") return null;
	const parts = url.pathname.split("/").filter(Boolean);
	if (parts.length < 2) return null;
	const owner = parts[0]!;
	const repo = parts[1]!.replace(/\.git$/i, "");
	if (parts.length >= 4 && (parts[2] === "blob" || parts[2] === "tree")) {
		return {
			owner,
			repo,
			branch: parts[3],
			subPath: parts.slice(4).join("/"),
			isBlob: parts[2] === "blob",
		};
	}
	return { owner, repo };
}

/** Import one or more real `SKILL.md` skills from a raw HTTPS URL, GitHub blob URL, or GitHub repository/folder. */
export async function importSkillFromSource(input: { source: string; id?: string; scope?: string; cwd?: string }): Promise<{
	imported: Array<{ id: string; name: string; description: string }>;
	capabilities: JsonObject;
}> {
	assertNodeWritesEnabled();
	const raw = input.source.trim();
	if (!raw) throw new Error("请提供技能的 GitHub 仓库、SKILL.md 链接或 raw URL");

	const gh = parseGitHubLocation(raw);
	const filesToInstall: Array<{ id: string; content: string }> = [];

	if (gh?.isBlob && gh.branch && gh.subPath) {
		const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${gh.branch}/${gh.subPath}`;
		const content = await fetchBoundedText(rawUrl);
		const folderName = gh.subPath.split("/").at(-2) ?? basename(gh.subPath, ".md");
		filesToInstall.push({ id: sanitizeSkillId(input.id || folderName || gh.repo), content });
	} else if (gh) {
		const repoMetaRaw = await fetchBoundedText(`https://api.github.com/repos/${gh.owner}/${gh.repo}`, { accept: "application/vnd.github+json" });
		const repoMeta = object(JSON.parse(repoMetaRaw));
		const branch = gh.branch || (typeof repoMeta.default_branch === "string" && repoMeta.default_branch) || "main";
		const treeRaw = await fetchBoundedText(`https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, {
			accept: "application/vnd.github+json",
			maxBytes: 2 * 1024 * 1024,
		});
		const treeData = object(JSON.parse(treeRaw));
		const treeEntries = Array.isArray(treeData.tree) ? treeData.tree : [];
		const prefix = gh.subPath ? `${gh.subPath.replace(/\/+$/, "")}/` : "";
		const skillPaths = treeEntries
			.filter((entry): entry is { path: string; type: string } =>
				Boolean(entry && typeof entry === "object" && (entry as { type?: unknown }).type === "blob" && typeof (entry as { path?: unknown }).path === "string"))
			.map((entry) => entry.path)
			.filter((filePath) => {
				if (prefix && filePath !== gh.subPath && !filePath.startsWith(prefix)) return false;
				return /(?:^|\/)SKILL\.md$/i.test(filePath);
			})
			.slice(0, 20);

		if (skillPaths.length === 0) {
			throw new Error(`仓库 ${gh.owner}/${gh.repo}${gh.subPath ? `/${gh.subPath}` : ""} 中未发现 SKILL.md 文件`);
		}
		for (const filePath of skillPaths) {
			const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${branch}/${filePath}`;
			const content = await fetchBoundedText(rawUrl);
			const parentFolder = filePath.includes("/") ? filePath.split("/").at(-2)! : gh.repo;
			const id = sanitizeSkillId(skillPaths.length === 1 && input.id ? input.id : parentFolder);
			filesToInstall.push({ id, content });
		}
	} else {
		const url = assertSafePublicHttpsUrl(raw);
		const content = await fetchBoundedText(url.toString());
		const segs = url.pathname.split("/").filter(Boolean);
		const guess = segs.at(-1)?.toLowerCase() === "skill.md" ? segs.at(-2) : segs.at(-1)?.replace(/\.md$/i, "");
		filesToInstall.push({ id: sanitizeSkillId(input.id || guess || "imported-skill"), content });
	}

	const imported: Array<{ id: string; name: string; description: string }> = [];
	for (const item of filesToInstall) {
		const meta = parseSkillMetadata(item.content, item.id);
		await installSkill({
			id: item.id,
			name: meta.name,
			description: meta.description,
			content: item.content,
		});
		imported.push({ id: item.id, name: meta.name, description: meta.description });
	}
	return {
		imported,
		capabilities: await getConversationCapabilities(input.scope, input.cwd),
	};
}

/** Fetch live discoverable skills, plugins, and MCP packages from a GitHub repository. */
/**
 * Read a package registry URL on behalf of an installed Pi extension.
 *
 * Third-party Pi extensions run in a network-denied process (see
 * agent/extension-host-worker.ts: denyAmbientNetwork) and are expected to use an
 * explicitly authorized OS capability instead. This is that capability, and it is
 * deliberately narrower than a general HTTP proxy:
 *   - HTTPS only, public hosts only (reuses assertSafePublicHttpsUrl, so all the
 *     private/loopback/link-local rejections apply unchanged).
 *   - GET only, no request headers or body from the caller.
 *   - Capped at 2 MiB so a registry response cannot exhaust the daemon.
 * Request body, status and content type are returned; redirects are not followed
 * to a different host by the caller, it never sees anything but the payload.
 */
export async function fetchMarketplacePackageUrl(rawUrl: string, accept?: string): Promise<{
	status: number;
	contentType: string;
	body: string;
}> {
	const url = assertSafePublicHttpsUrl(rawUrl);
	const maxBytes = 2 * 1024 * 1024;
	const response = await fetch(url, {
		signal: AbortSignal.timeout(20_000),
		headers: {
			"User-Agent": "AetherOS-Marketplace/1.2",
			Accept: typeof accept === "string" && accept.trim() ? accept.trim().slice(0, 200) : "*/*",
		},
		redirect: "follow",
	});
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	if (reader) {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`远程响应超过大小限制 (${Math.round(maxBytes / 1024)} KB)`);
			}
			chunks.push(value);
		}
	}
	return {
		status: response.status,
		contentType: response.headers.get("content-type") ?? "",
		body: Buffer.concat(chunks).toString("utf8"),
	};
}

export async function fetchMarketplaceRepoCatalog(repoUrl: string): Promise<FetchedMarketplaceRepo> {
	const gh = parseGitHubLocation(repoUrl);
	if (!gh) {
		throw new Error("目前在线拉取支持 GitHub 仓库地址（例如 https://github.com/obra/superpowers）");
	}
	const repoMetaRaw = await fetchBoundedText(`https://api.github.com/repos/${gh.owner}/${gh.repo}`, { accept: "application/vnd.github+json" });
	const repoMeta = object(JSON.parse(repoMetaRaw));
	const defaultBranch = gh.branch || (typeof repoMeta.default_branch === "string" && repoMeta.default_branch) || "main";
	const description = typeof repoMeta.description === "string" ? repoMeta.description : "";
	const stars = typeof repoMeta.stargazers_count === "number" ? repoMeta.stargazers_count : 0;

	const treeRaw = await fetchBoundedText(`https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`, {
		accept: "application/vnd.github+json",
		maxBytes: 2 * 1024 * 1024,
	});
	const treeData = object(JSON.parse(treeRaw));
	const treeEntries = Array.isArray(treeData.tree) ? treeData.tree : [];
	const blobPaths = treeEntries
		.filter((entry): entry is { path: string; type: string } =>
			Boolean(entry && typeof entry === "object" && (entry as { type?: unknown }).type === "blob" && typeof (entry as { path?: unknown }).path === "string"))
		.map((entry) => entry.path);

	const items: DiscoveredRepoItem[] = [];

	// 1. Discover SKILL.md entries
	const skillPaths = blobPaths.filter((p) => /(?:^|\/)SKILL\.md$/i.test(p)).slice(0, 40);
	for (const skillPath of skillPaths) {
		const folder = skillPath.includes("/") ? skillPath.split("/").at(-2)! : gh.repo;
		const id = sanitizeSkillId(folder);
		items.push({
			id: `repo-skill-${id}`,
			kind: "skills",
			name: folder,
			description: `来自 ${gh.owner}/${gh.repo} (${skillPath})`,
			source: `https://github.com/${gh.owner}/${gh.repo}/blob/${defaultBranch}/${skillPath}`,
			importUrl: `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${defaultBranch}/${skillPath}`,
			path: skillPath,
			tags: ["SKILL.md", gh.repo],
		});
	}

	// 2. Check root package.json for Pi extension / MCP package declaration
	if (blobPaths.includes("package.json")) {
		try {
			const pkgRaw = await fetchBoundedText(`https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${defaultBranch}/package.json`, { maxBytes: 128 * 1024 });
			const pkgJson = object(JSON.parse(pkgRaw));
			const pkgName = typeof pkgJson.name === "string" ? pkgJson.name : `${gh.owner}/${gh.repo}`;
			const pkgDesc = typeof pkgJson.description === "string" && pkgJson.description ? pkgJson.description : description || `${gh.owner}/${gh.repo} 扩展包`;
			const keywords = stringList(pkgJson.keywords);
			const looksMcp = /mcp/i.test(pkgName) || keywords.some((k) => /mcp/i.test(k));
			items.unshift({
				id: `repo-pkg-${sanitizeSkillId(pkgName)}`,
				kind: looksMcp ? "mcp" : "plugins",
				name: pkgName,
				description: pkgDesc,
				source: `git:github.com/${gh.owner}/${gh.repo}`,
				path: "package.json",
				tags: [...new Set([looksMcp ? "MCP" : "Git 插件", ...keywords.slice(0, 3)])],
			});
		} catch { /* ignore unreadable package.json */ }
	}

	return {
		repoUrl: `https://github.com/${gh.owner}/${gh.repo}`,
		owner: gh.owner,
		repo: gh.repo,
		defaultBranch,
		description,
		stars,
		items,
	};
}

/** Read owner-saved custom marketplace repositories from `~/.aether/agent/marketplace_repos.json`. */
export async function getCustomMarketplaceRepos(): Promise<CustomMarketplaceRepoRecord[]> {
	try {
		const raw = JSON.parse(await readFile(customReposPath, "utf8")) as unknown;
		if (!Array.isArray(raw)) return [];
		return raw.filter((item): item is CustomMarketplaceRepoRecord =>
			Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && typeof (item as { url?: unknown }).url === "string"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** Save owner-managed custom marketplace repositories atomically. */
export async function saveCustomMarketplaceRepos(repos: CustomMarketplaceRepoRecord[]): Promise<CustomMarketplaceRepoRecord[]> {
	assertNodeWritesEnabled();
	const sanitized = repos
		.filter((item) => item && typeof item.name === "string" && item.name.trim() && typeof item.url === "string" && item.url.trim())
		.slice(0, 100)
		.map((item) => ({
			...item,
			name: item.name.trim().slice(0, 120),
			url: item.url.trim().slice(0, 400),
		}));
	await mkdir(agentDir, { recursive: true, mode: 0o700 });
	const tmp = `${customReposPath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(sanitized, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(tmp, customReposPath);
	} finally {
		await rm(tmp, { force: true }).catch(() => undefined);
	}
	return sanitized;
}

async function runNpm(args: string[]): Promise<void> {
	await mkdir(npmDir, { recursive: true, mode: 0o700 });
	try {
		await execFileBounded("npm", args, { cwd: npmDir, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024 });
	} catch (error) {
		const detail = error && typeof error === "object" && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "").trim() : "";
		throw new Error(`npm ${args[0]} failed${detail ? `: ${detail.slice(-2000)}` : `: ${error instanceof Error ? error.message : String(error)}`}`);
	}
}

async function runGit(args: string[], cwd: string): Promise<void> {
	try {
		await execFileBounded("git", args, {
			cwd,
			timeout: 5 * 60_000,
			maxBuffer: 8 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
	} catch (error) {
		const detail = error && typeof error === "object" && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "").trim() : "";
		throw new Error(`git ${args[0]} failed${detail ? `: ${detail.slice(-2000)}` : `: ${error instanceof Error ? error.message : String(error)}`}`);
	}
}

/** Install an npm or git capability package and persist it only after installation succeeds. */
export async function installConversationPackage(source: string, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const normalized = source.trim();
	const parsed = parsePackageSource(normalized);
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const packages = stringList(settings.packages);
	if (packages.includes(normalized)) throw new Error(`Package is already configured: ${normalized}`);

	if (parsed.kind === "npm") {
		await runNpm(["install", parsed.spec, "--legacy-peer-deps", "--no-audit", "--no-fund"]);
		const installedPath = join(npmDir, "node_modules", parsed.name);
		try {
			const info = await lstat(installedPath);
			if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("installed package path is unsafe");
		} catch (error) {
			throw new Error(`npm completed but package could not be verified at ${installedPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	} else {
		await mkdir(gitPackagesDir, { recursive: true, mode: 0o700 });
		const targetDir = join(gitPackagesDir, parsed.dirName);
		await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
		try {
			await runGit(["clone", "--depth", "1", parsed.cloneUrl, targetDir], gitPackagesDir);
			if (parsed.ref) {
				await runGit(["fetch", "--depth", "1", "origin", parsed.ref], targetDir);
				await runGit(["checkout", "FETCH_HEAD"], targetDir);
			}
			const info = await lstat(targetDir);
			if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("cloned repository path is unsafe");
		} catch (error) {
			await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}

	settings.packages = [...packages, normalized];
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities(scope, cwd);
}

/** Uninstall an npm or git capability package and remove its configured source. */
export async function removeConversationPackage(source: string, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const normalized = source.trim();
	if (!normalized) throw new Error("Missing package source");
	const parsed = parsePackageSource(normalized);
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const packages = stringList(settings.packages);
	const next = packages.filter((item) => {
		if (item === normalized) return false;
		try {
			const other = parsePackageSource(item);
			if (parsed.kind === "npm" && other.kind === "npm" && other.name === parsed.name) return false;
			if (parsed.kind === "git" && other.kind === "git" && other.dirName === parsed.dirName) return false;
		} catch { /* keep unparseable entries unless exact match */ }
		return true;
	});
	if (next.length === packages.length) throw new Error(`Package is not configured: ${normalized}`);

	if (parsed.kind === "npm") {
		await runNpm(["uninstall", parsed.name, "--no-audit", "--no-fund"]);
	} else {
		await rm(join(gitPackagesDir, parsed.dirName), { recursive: true, force: true });
	}
	settings.packages = next;
	settings.disabledPackages = stringList(settings.disabledPackages).filter((item) => item !== normalized);
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities(scope, cwd);
}

/** Enable or disable an installed npm/git package without uninstalling its files. */
export async function setPackageEnabled(source: string, enabled: boolean, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const normalized = source.trim();
	if (!normalized) throw new Error("Package source is required");
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const disabled = new Set(stringList(settings.disabledPackages));
	if (enabled) disabled.delete(normalized);
	else disabled.add(normalized);
	settings.disabledPackages = [...disabled].sort();
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities(scope, cwd);
}

/** Enable or disable a local or package-provided Pi extension without deleting its source file. */
export async function setExtensionEnabled(idOrPath: string, enabled: boolean, scope?: string, cwd?: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const target = idOrPath.trim();
	if (!target) throw new Error("Extension identifier is required");
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const disabled = new Set(stringList(settings.disabledExtensions));
	if (enabled) {
		disabled.delete(target);
		disabled.delete(basename(target));
	} else {
		disabled.add(target);
	}
	settings.disabledExtensions = [...disabled].sort();
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities(scope, cwd);
}
