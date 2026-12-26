import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { dataDir } from "./paths.js";

export type PreviewMode = "static" | "command";
export type PreviewServerStatus = "idle" | "starting" | "running" | "error" | "stopped";
export type PreviewTunnelStatus = "idle" | "starting" | "running" | "error";

export interface PreviewLogEntry {
	ts: number;
	stream: "stdout" | "stderr" | "system";
	text: string;
}

export interface ProjectPreviewDetection {
	cwd: string;
	detectedKind: "node-dev" | "static-html" | "python-web" | "unknown";
	framework: string;
	suggestedMode: PreviewMode;
	suggestedCommand?: string;
	packageScripts: Array<{ name: string; command: string; script: string }>;
	staticRoot?: string;
	entryFile?: string;
	htmlFiles: string[];
	hasCloudflared: boolean;
}

export interface PreviewTunnelState {
	status: PreviewTunnelStatus;
	provider?: "cloudflared" | "localhost.run";
	targetUrl?: string;
	publicUrl?: string;
	error?: string;
	startedAt?: number;
}

export interface ProjectPreviewState {
	cwd: string;
	status: PreviewServerStatus;
	mode?: PreviewMode;
	command?: string;
	staticRoot?: string;
	entryFile?: string;
	url?: string;
	port?: number;
	pid?: number;
	startedAt?: number;
	error?: string;
	logs: PreviewLogEntry[];
	tunnel: PreviewTunnelState;
}

interface ManagedTunnel {
	child: ChildProcess;
	state: PreviewTunnelState;
}

interface ManagedPreview {
	cwd: string;
	mode: PreviewMode;
	status: PreviewServerStatus;
	command?: string;
	staticRoot?: string;
	entryFile?: string;
	url?: string;
	port?: number;
	pid?: number;
	startedAt: number;
	error?: string;
	logs: PreviewLogEntry[];
	httpServer?: Server;
	watcher?: FSWatcher;
	sseClients: Set<ServerResponse>;
	child?: ChildProcess;
	tunnel?: ManagedTunnel;
}

const MAX_LOG_LINES = 200;
const previewsByCwd = new Map<string, ManagedPreview>();

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".cjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

const INJECTED_PREVIEW_BRIDGE = `
<script data-aether-preview-bridge>
(function(){
  try {
    var es = new EventSource('/__aether_reload');
    es.onmessage = function(ev){ if (ev.data === 'reload') window.location.reload(); };
  } catch (e) {}
  var active = false;
  var style = document.createElement('style');
  style.textContent = '.aether-inspector-highlight{outline:2px solid #3b82f6!important;outline-offset:1px!important;background-color:rgba(59,130,246,0.1)!important;cursor:crosshair!important;}';
  (document.head || document.documentElement).appendChild(style);
  window.addEventListener('message', function(e){
    if (e.data && e.data.type === 'AETHER_SET_INSPECTOR') active = Boolean(e.data.active);
  });
  document.addEventListener('mouseover', function(e){
    if (!active) return;
    var el = e.target;
    if (el && el !== document.body && el.classList) el.classList.add('aether-inspector-highlight');
  }, true);
  document.addEventListener('mouseout', function(e){
    if (!active) return;
    var el = e.target;
    if (el && el.classList) el.classList.remove('aether-inspector-highlight');
  }, true);
  document.addEventListener('click', function(e){
    if (!active) return;
    e.preventDefault();
    e.stopPropagation();
    var el = e.target;
    if (!el) return;
    if (el.classList) el.classList.remove('aether-inspector-highlight');
    var selector = (el.tagName || 'div').toLowerCase();
    if (el.id) selector += '#' + el.id;
    else if (el.className && typeof el.className === 'string') {
      var cls = el.className.split(/\\s+/).filter(function(c){ return c && c.indexOf('aether') === -1; }).slice(0, 2).join('.');
      if (cls) selector += '.' + cls;
    }
    window.parent.postMessage({
      type: 'AETHER_ELEMENT_PICKED',
      tagName: (el.tagName || 'div').toLowerCase(),
      selector: selector,
      className: typeof el.className === 'string' ? el.className : '',
      id: el.id || '',
      text: ((el.innerText || el.textContent || '') + '').trim().slice(0, 60)
    }, '*');
  }, true);
  try {
    var postErr = function(kind, msg, source, line, col, stack) {
      try {
        window.parent.postMessage({
          type: 'AETHER_PREVIEW_ERROR',
          kind: kind,
          message: String(msg || 'Unknown error').slice(0, 600),
          source: source ? String(source).slice(0, 240) : '',
          line: typeof line === 'number' ? line : undefined,
          col: typeof col === 'number' ? col : undefined,
          stack: stack ? String(stack).slice(0, 1200) : ''
        }, '*');
      } catch (e) {}
    };
    window.addEventListener('error', function(ev) {
      if (!ev) return;
      var err = ev.error;
      postErr('error', ev.message || (err && err.message) || 'Script error', ev.filename, ev.lineno, ev.colno, err && err.stack);
    });
    window.addEventListener('unhandledrejection', function(ev) {
      var reason = ev && ev.reason;
      var msg = reason && reason.message ? reason.message : String(reason || 'Unhandled Promise Rejection');
      postErr('unhandledrejection', msg, '', undefined, undefined, reason && reason.stack);
    });
    var origConsoleError = console.error;
    console.error = function() {
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) {
          var a = arguments[i];
          if (a instanceof Error) parts.push(a.stack || a.message);
          else if (typeof a === 'object' && a !== null) {
            try { parts.push(JSON.stringify(a)); } catch (e) { parts.push(String(a)); }
          } else parts.push(String(a));
        }
        postErr('console.error', parts.join(' '));
      } catch (e) {}
      if (typeof origConsoleError === 'function') return origConsoleError.apply(console, arguments);
    };
  } catch (e) {}
})();
</script>`;

function stripAnsi(input: string): string {
	return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function pushLog(preview: ManagedPreview, stream: PreviewLogEntry["stream"], raw: string): void {
	const cleaned = stripAnsi(raw).replace(/\r/g, "\n");
	for (const line of cleaned.split("\n")) {
		const trimmed = line.trimEnd();
		if (!trimmed) continue;
		preview.logs.push({ ts: Date.now(), stream, text: trimmed.slice(0, 600) });
		if (preview.logs.length > MAX_LOG_LINES) {
			preview.logs.splice(0, preview.logs.length - MAX_LOG_LINES);
		}
	}
}

export function extractLocalServerUrl(text: string): { url: string; port: number } | undefined {
	const cleaned = stripAnsi(text);
	const match = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(\/[^\s"'<>)]*)?/i.exec(cleaned);
	if (!match) return undefined;
	const port = Number(match[1]);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
	const pathPart = match[2] || "/";
	const scheme = match[0].toLowerCase().startsWith("https://") ? "https" : "http";
	return { url: `${scheme}://127.0.0.1:${port}${pathPart === "/" ? "" : pathPart}`, port };
}

export function extractTunnelPublicUrl(text: string): string | undefined {
	const cleaned = stripAnsi(text);
	const cf = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(cleaned);
	if (cf) return cf[0];
	const lhr = /https:\/\/[a-z0-9.-]+\.(?:lhr\.life|localhost\.run)/i.exec(cleaned);
	if (lhr) return lhr[0];
	return undefined;
}

export function parseLoopbackTarget(rawUrl: string): { host: string; port: number; normalizedUrl: string } {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error("无效的本地预览地址，请输入如 http://127.0.0.1:5173 的地址");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("仅支持 http:// 或 https:// 本地预览地址");
	}
	const host = parsed.hostname.toLowerCase();
	if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
		throw new Error("公网隧道仅允许转发本机地址（localhost / 127.0.0.1）");
	}
	const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("本地预览端口无效");
	}
	return { host: "127.0.0.1", port, normalizedUrl: `${parsed.protocol}//127.0.0.1:${port}` };
}

function findCloudflaredBinary(): string | undefined {
	const candidates = [
		join(dataDir, "bin", "cloudflared"),
		"/opt/homebrew/bin/cloudflared",
		"/usr/local/bin/cloudflared",
		"/usr/bin/cloudflared",
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	const pathDirs = (process.env.PATH ?? "").split(":");
	for (const dir of pathDirs) {
		if (!dir) continue;
		const full = join(dir, "cloudflared");
		if (existsSync(full)) return full;
	}
	return undefined;
}

function serializePreview(cwd: string, preview?: ManagedPreview): ProjectPreviewState {
	if (!preview) {
		return {
			cwd,
			status: "idle",
			logs: [],
			tunnel: { status: "idle" },
		};
	}
	return {
		cwd: preview.cwd,
		status: preview.status,
		mode: preview.mode,
		command: preview.command,
		staticRoot: preview.staticRoot,
		entryFile: preview.entryFile,
		url: preview.url,
		port: preview.port,
		pid: preview.pid,
		startedAt: preview.startedAt,
		error: preview.error,
		logs: preview.logs.slice(-120),
		tunnel: preview.tunnel ? { ...preview.tunnel.state } : { status: "idle" },
	};
}

function killProcessTree(child: ChildProcess | undefined): void {
	if (!child || child.killed) return;
	const pid = child.pid;
	try {
		if (pid && process.platform !== "win32") {
			process.kill(-pid, "SIGTERM");
		} else {
			child.kill("SIGTERM");
		}
	} catch {
		try { child.kill("SIGTERM"); } catch { /* ignore */ }
	}
	const forceTimer = setTimeout(() => {
		try {
			if (pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch { /* already dead */ }
	}, 2000);
	forceTimer.unref();
}

const IGNORED_SCAN_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"public",
	"out",
	"target",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
]);

async function readPackagePreviewMeta(dir: string): Promise<{
	framework: string;
	scripts: Array<{ name: string; command: string; script: string }>;
} | null> {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return null;
	try {
		const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
			scripts?: Record<string, string>;
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
		let framework = "Node.js";
		if (deps.next) framework = "Next.js";
		else if (deps.nuxt) framework = "Nuxt";
		else if (deps.astro) framework = "Astro";
		else if (deps.vite) framework = deps.vue ? "Vue + Vite" : deps.react ? "React + Vite" : "Vite";
		else if (deps.react) framework = "React";
		else if (deps.vue) framework = "Vue";
		else if (deps.svelte) framework = "Svelte";

		const pm = existsSync(join(dir, "pnpm-lock.yaml"))
			? "pnpm"
			: existsSync(join(dir, "yarn.lock"))
				? "yarn"
				: existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))
					? "bun"
					: "npm run";

		const preferredOrder = ["dev", "dev:web", "start", "preview", "serve", "storybook"];
		const rawScripts = pkg.scripts ?? {};
		const scripts: Array<{ name: string; command: string; script: string }> = [];
		for (const name of preferredOrder) {
			if (typeof rawScripts[name] === "string" && rawScripts[name]!.trim()) {
				const command = pm === "npm run" ? `npm run ${name}` : `${pm} ${name}`;
				scripts.push({ name, command, script: rawScripts[name]! });
			}
		}
		return { framework, scripts };
	} catch {
		return null;
	}
}

export async function detectProjectPreview(rawCwd: string): Promise<ProjectPreviewDetection> {
	const cwd = resolve(rawCwd);
	const hasCloudflared = Boolean(findCloudflaredBinary());
	let rootHtmlFiles: string[] = [];
	const childDirs: Array<{ name: string; mtimeMs: number }> = [];
	try {
		const entries = await readdir(cwd, { withFileTypes: true });
		rootHtmlFiles = entries
			.filter((e) => e.isFile() && /\.html?$/i.test(e.name))
			.map((e) => e.name)
			.sort((a, b) => (a.toLowerCase() === "index.html" ? -1 : b.toLowerCase() === "index.html" ? 1 : a.localeCompare(b)));

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (entry.name.startsWith(".") || IGNORED_SCAN_DIRS.has(entry.name)) continue;
			try {
				const info = await stat(join(cwd, entry.name));
				childDirs.push({ name: entry.name, mtimeMs: info.mtimeMs });
			} catch {
				// ignore unreadable dir
			}
		}
		childDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		rootHtmlFiles = [];
	}

	// Check built static output folders (dist/build/public/out)
	const builtHtmlFiles: string[] = [];
	let builtStaticDir: string | undefined;
	for (const sub of ["dist", "build", "public", "out"]) {
		const candidate = join(cwd, sub, "index.html");
		if (existsSync(candidate)) {
			builtHtmlFiles.push(`${sub}/index.html`);
			if (!builtStaticDir) builtStaticDir = join(cwd, sub);
		}
	}

	// Scan up to 24 1-level child directories for nested projects (e.g. ~/.aether/workspace/pelican-bike/index.html)
	const subdirHtmlCandidates: Array<{ relPath: string; mtimeMs: number }> = [];
	const subdirNodeProjects: Array<{
		dirName: string;
		framework: string;
		mtimeMs: number;
		scripts: Array<{ name: string; command: string; script: string }>;
	}> = [];
	const hasRootPkg = existsSync(join(cwd, "package.json"));

	for (const dir of childDirs.slice(0, 24)) {
		const dirFull = join(cwd, dir.name);
		try {
			const subEntries = await readdir(dirFull, { withFileTypes: true });
			const subHtmls = subEntries
				.filter((e) => e.isFile() && /\.html?$/i.test(e.name))
				.map((e) => e.name)
				.sort((a, b) => (a.toLowerCase() === "index.html" ? -1 : b.toLowerCase() === "index.html" ? 1 : a.localeCompare(b)));
			for (const file of subHtmls.slice(0, 2)) {
				let mtimeMs = dir.mtimeMs;
				try {
					mtimeMs = (await stat(join(dirFull, file))).mtimeMs;
				} catch { /* use dir mtime */ }
				subdirHtmlCandidates.push({ relPath: `${dir.name}/${file}`, mtimeMs });
			}
		} catch {
			// ignore unreadable subdir
		}
		if (!hasRootPkg) {
			const subPkg = await readPackagePreviewMeta(dirFull);
			if (subPkg && subPkg.scripts.length > 0) {
				subdirNodeProjects.push({
					dirName: dir.name,
					framework: subPkg.framework,
					mtimeMs: dir.mtimeMs,
					scripts: subPkg.scripts.map((s) => ({
						name: `${dir.name}:${s.name}`,
						command: `cd ${JSON.stringify(dir.name)} && ${s.command}`,
						script: s.script,
					})),
				});
			}
		}
	}
	subdirHtmlCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const subdirHtmlFiles = subdirHtmlCandidates.map((c) => c.relPath);

	const htmlFiles = Array.from(new Set([...rootHtmlFiles, ...builtHtmlFiles, ...subdirHtmlFiles]));

	let staticRoot: string | undefined;
	let entryFile: string | undefined;
	if (rootHtmlFiles.includes("index.html")) {
		staticRoot = cwd;
		entryFile = "index.html";
	} else if (rootHtmlFiles.length > 0) {
		staticRoot = cwd;
		entryFile = rootHtmlFiles[0];
	} else if (builtStaticDir && builtHtmlFiles.length > 0) {
		staticRoot = builtStaticDir;
		entryFile = builtHtmlFiles[0];
	} else if (subdirHtmlFiles.length > 0) {
		entryFile = subdirHtmlFiles[0];
		staticRoot = join(cwd, dirname(subdirHtmlFiles[0]!));
	}

	// Check root package.json scripts
	const rootPkg = await readPackagePreviewMeta(cwd);
	const packageScripts: ProjectPreviewDetection["packageScripts"] = rootPkg
		? [...rootPkg.scripts]
		: subdirNodeProjects.flatMap((p) => p.scripts);
	const framework = rootPkg?.framework ?? (staticRoot ? "Static HTML" : subdirNodeProjects[0]?.framework ?? "Project");

	if (rootPkg && rootPkg.scripts.length > 0) {
		return {
			cwd,
			detectedKind: "node-dev",
			framework: rootPkg.framework,
			suggestedMode: "command",
			suggestedCommand: rootPkg.scripts[0]!.command,
			packageScripts,
			staticRoot,
			entryFile,
			htmlFiles,
			hasCloudflared,
		};
	}

	// If no root package.json, compare newest subdir static HTML vs newest subdir Node project
	const newestHtmlMtime = subdirHtmlCandidates[0]?.mtimeMs ?? -1;
	const newestNode = subdirNodeProjects[0];
	if (newestNode && (!staticRoot || (rootHtmlFiles.length === 0 && newestNode.mtimeMs > newestHtmlMtime))) {
		return {
			cwd,
			detectedKind: "node-dev",
			framework: newestNode.framework,
			suggestedMode: "command",
			suggestedCommand: newestNode.scripts[0]!.command,
			packageScripts,
			staticRoot,
			entryFile,
			htmlFiles,
			hasCloudflared,
		};
	}

	if (staticRoot && entryFile) {
		return {
			cwd,
			detectedKind: "static-html",
			framework: "Static HTML",
			suggestedMode: "static",
			packageScripts,
			staticRoot,
			entryFile,
			htmlFiles,
			hasCloudflared,
		};
	}

	// Check simple Python web entrypoints
	for (const pyEntry of ["app.py", "main.py", "server.py", "manage.py"]) {
		if (existsSync(join(cwd, pyEntry))) {
			const suggestedCommand = pyEntry === "manage.py" ? "python3 manage.py runserver 127.0.0.1:8000" : `python3 ${pyEntry}`;
			return {
				cwd,
				detectedKind: "python-web",
				framework: "Python",
				suggestedMode: "command",
				suggestedCommand,
				packageScripts,
				staticRoot,
				entryFile,
				htmlFiles,
				hasCloudflared,
			};
		}
	}

	return {
		cwd,
		detectedKind: "unknown",
		framework,
		suggestedMode: "static",
		packageScripts,
		staticRoot: cwd,
		entryFile: "index.html",
		htmlFiles,
		hasCloudflared,
	};
}

export function getProjectPreviewStatus(rawCwd: string): ProjectPreviewState {
	const cwd = resolve(rawCwd);
	return serializePreview(cwd, previewsByCwd.get(cwd));
}

async function stopManagedResources(preview: ManagedPreview): Promise<void> {
	if (preview.tunnel) {
		killProcessTree(preview.tunnel.child);
		preview.tunnel = undefined;
	}
	if (preview.watcher) {
		try { preview.watcher.close(); } catch { /* ignore */ }
		preview.watcher = undefined;
	}
	for (const client of preview.sseClients) {
		try { client.end(); } catch { /* ignore */ }
	}
	preview.sseClients.clear();
	if (preview.httpServer) {
		const srv = preview.httpServer;
		preview.httpServer = undefined;
		await new Promise<void>((res) => srv.close(() => res()));
	}
	if (preview.child) {
		killProcessTree(preview.child);
		preview.child = undefined;
	}
}

export async function stopProjectPreview(rawCwd: string): Promise<ProjectPreviewState> {
	const cwd = resolve(rawCwd);
	const existing = previewsByCwd.get(cwd);
	if (!existing) return serializePreview(cwd);
	await stopManagedResources(existing);
	existing.status = "stopped";
	existing.url = undefined;
	existing.port = undefined;
	existing.pid = undefined;
	pushLog(existing, "system", "已停止本地预览服务。");
	return serializePreview(cwd, existing);
}

function isPathInside(root: string, target: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}

async function resolveStaticEntryFile(
	realCwd: string,
	explicitStaticRoot: string | undefined,
	entryFileInput: string | undefined,
): Promise<{ serveRoot: string; serveEntry: string; displayEntry: string }> {
	const raw = (entryFileInput || "index.html")
		.trim()
		.replace(/^file:\/\//i, "")
		.replace(/#L?\d+(?:-L?\d+)?$/i, "")
		.replace(/^\.\//, "");
	const cleaned = raw || "index.html";

	const candidates: string[] = [];
	if (isAbsolute(cleaned)) {
		candidates.push(resolve(cleaned));
	} else {
		const rel = cleaned.replace(/^\/+/, "");
		if (explicitStaticRoot) candidates.push(resolve(explicitStaticRoot, rel));
		candidates.push(resolve(realCwd, rel));
		const cwdBase = basename(realCwd);
		const normalizedRel = rel.replace(/\\/g, "/");
		if (cwdBase && normalizedRel.startsWith(`${cwdBase}/`)) {
			candidates.push(resolve(realCwd, normalizedRel.slice(cwdBase.length + 1)));
		}
	}

	for (const candidate of candidates) {
		try {
			const realTarget = await realpath(candidate);
			if (!isPathInside(realCwd, realTarget)) {
				throw new Error("静态预览文件必须位于当前工作区内");
			}
			const info = await stat(realTarget);
			if (info.isDirectory()) {
				const dirIndex = join(realTarget, "index.html");
				if (existsSync(dirIndex)) {
					const realIdx = await realpath(dirIndex);
					if (isPathInside(realCwd, realIdx)) {
						return {
							serveRoot: realTarget,
							serveEntry: "index.html",
							displayEntry: relative(realCwd, realIdx).replace(/\\/g, "/"),
						};
					}
				}
				continue;
			}
			if (!info.isFile()) continue;

			// Auto-root to the entry file's directory when no explicit staticRoot was forced
			// so nested projects like `pelican-bike/index.html` resolve sibling & root-relative assets cleanly.
			const serveRoot =
				explicitStaticRoot && isPathInside(explicitStaticRoot, realTarget)
					? explicitStaticRoot
					: dirname(realTarget);
			const serveEntry = relative(serveRoot, realTarget).replace(/\\/g, "/");
			const displayEntry = relative(realCwd, realTarget).replace(/\\/g, "/");
			return { serveRoot, serveEntry, displayEntry };
		} catch (err) {
			if (err instanceof Error && err.message.includes("必须位于当前工作区内")) throw err;
		}
	}

	throw new Error(`未找到可预览的入口文件：${cleaned}`);
}

async function startStaticPreviewServer(
	cwd: string,
	staticRootInput: string | undefined,
	entryFileInput: string | undefined,
	requestedPort?: number,
): Promise<ManagedPreview> {
	const realCwd = await realpath(cwd);
	let explicitStaticRoot: string | undefined;
	if (staticRootInput) {
		const candidateRoot = resolve(realCwd, staticRootInput);
		const relRoot = relative(realCwd, candidateRoot);
		if (relRoot.startsWith("..") || relRoot.includes("/../")) {
			throw new Error("静态预览目录必须位于当前工作区内");
		}
		if (existsSync(candidateRoot)) {
			const realExplicit = await realpath(candidateRoot);
			if (!isPathInside(realCwd, realExplicit)) {
				throw new Error("静态预览目录必须位于当前工作区内");
			}
			if (realExplicit !== realCwd) {
				explicitStaticRoot = realExplicit;
			}
		}
	}

	const { serveRoot: rootDir, serveEntry: entryFile, displayEntry } = await resolveStaticEntryFile(
		realCwd,
		explicitStaticRoot,
		entryFileInput,
	);
	const preview: ManagedPreview = {
		cwd,
		mode: "static",
		status: "starting",
		staticRoot: rootDir,
		entryFile: displayEntry,
		startedAt: Date.now(),
		logs: [],
		sseClients: new Set(),
	};

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const rawUrl = req.url || "/";
		const pathname = decodeURIComponent(rawUrl.split("?")[0] || "/");

		if (pathname === "/__aether_reload") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			});
			res.write(": connected\n\n");
			preview.sseClients.add(res);
			req.on("close", () => preview.sseClients.delete(res));
			return;
		}

		const targetRel = pathname === "/" ? entryFile : pathname.replace(/^\/+/, "");
		let fullPath = resolve(rootDir, targetRel);
		const checkRel = relative(rootDir, fullPath);
		if (checkRel.startsWith("..")) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Forbidden");
			return;
		}

		try {
			const info = await stat(fullPath);
			if (info.isDirectory()) {
				fullPath = join(fullPath, "index.html");
			}
		} catch {
			// SPA fallback to entryFile if extensionless route
			if (!extname(targetRel)) {
				const fallback = resolve(rootDir, entryFile);
				if (existsSync(fallback)) fullPath = fallback;
			}
		}

		try {
			const ext = extname(fullPath).toLowerCase();
			const mime = MIME_TYPES[ext] ?? "application/octet-stream";
			const buf = await readFile(fullPath);
			if (ext === ".html" || ext === ".htm") {
				const html = buf.toString("utf8");
				const injected = html.includes("</body>")
					? html.replace("</body>", `${INJECTED_PREVIEW_BRIDGE}</body>`)
					: `${html}${INJECTED_PREVIEW_BRIDGE}`;
				res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
				res.end(injected);
			} else {
				res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
				res.end(buf);
			}
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(`Not Found: ${pathname}`);
		}
	};

	const server = createServer((req, res) => {
		void handleRequest(req, res).catch((err) => {
			if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(err instanceof Error ? err.message : "Internal preview server error");
		});
	});

	await new Promise<void>((res, rej) => {
		server.once("error", rej);
		server.listen(requestedPort && requestedPort > 0 ? requestedPort : 0, "127.0.0.1", () => {
			server.removeListener("error", rej);
			res();
		});
	});

	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	const suffix = entryFile && entryFile.toLowerCase() !== "index.html" ? `/${encodeURI(entryFile)}` : "";
	preview.httpServer = server;
	preview.port = port;
	preview.url = `http://127.0.0.1:${port}${suffix}`;
	preview.status = "running";
	pushLog(preview, "system", `内置静态预览服务已启动：${preview.url}（入口：${displayEntry}，目录：${rootDir}，已启用保存自动热刷新）`);

	// Live-reload file watcher (debounced; recursive on macOS/Windows so asset folders hot-reload too)
	let reloadTimer: NodeJS.Timeout | undefined;
	try {
		const recursiveWatch = process.platform === "darwin" || process.platform === "win32";
		preview.watcher = watch(rootDir, { recursive: recursiveWatch }, (_event, filename) => {
			if (!filename) return;
			const parts = String(filename).split(/[\\/]/);
			if (parts.some((p) => p.startsWith(".") || p === "node_modules")) return;
			if (reloadTimer) clearTimeout(reloadTimer);
			reloadTimer = setTimeout(() => {
				for (const client of preview.sseClients) {
					try { client.write("data: reload\n\n"); } catch { preview.sseClients.delete(client); }
				}
				pushLog(preview, "system", `检测到 ${filename} 变更，已自动刷新预览`);
			}, 180);
		});
	} catch {
		// Watching is best-effort
	}

	return preview;
}

async function startCommandPreviewServer(cwd: string, command: string): Promise<ManagedPreview> {
	const trimmed = command.trim();
	if (!trimmed) throw new Error("请提供项目启动命令（例如 yarn dev 或 npm run dev）");

	const preview: ManagedPreview = {
		cwd,
		mode: "command",
		status: "starting",
		command: trimmed,
		startedAt: Date.now(),
		logs: [],
		sseClients: new Set(),
	};

	// SHELL is not exported everywhere (systemd units, CI); never fall back to a
	// macOS-only path on another platform.
	const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
	const child = spawn(shell, ["-lc", trimmed], {
		cwd,
		detached: process.platform !== "win32",
		env: {
			...process.env,
			BROWSER: "none",
			FORCE_COLOR: "0",
			NO_COLOR: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});

	preview.child = child;
	preview.pid = child.pid;
	pushLog(preview, "system", `正在启动项目开发服务：${trimmed}`);

	const handleChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
		const text = chunk.toString("utf8");
		pushLog(preview, stream, text);
		if (!preview.url) {
			const detected = extractLocalServerUrl(text);
			if (detected) {
				preview.url = detected.url;
				preview.port = detected.port;
				preview.status = "running";
				pushLog(preview, "system", `已检测到本地预览地址：${detected.url}`);
			}
		}
	};

	child.stdout?.on("data", (chunk: Buffer) => handleChunk("stdout", chunk));
	child.stderr?.on("data", (chunk: Buffer) => handleChunk("stderr", chunk));

	child.on("error", (err) => {
		preview.status = "error";
		preview.error = err.message;
		pushLog(preview, "stderr", `启动失败：${err.message}`);
	});

	child.on("exit", (code, signal) => {
		if (preview.status !== "stopped") {
			preview.status = code === 0 ? "stopped" : "error";
			if (code !== 0 && !preview.error) {
				preview.error = signal ? `进程被信号终止 (${signal})` : `进程异常退出 (exit ${code ?? "?"})`;
			}
			pushLog(preview, code === 0 ? "system" : "stderr", `服务已退出（code=${code ?? "null"}, signal=${signal ?? "none"}）`);
		}
		preview.child = undefined;
		preview.pid = undefined;
	});

	// Wait briefly (up to 4s) to catch fast-starting servers synchronously for instant UI render
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline && preview.status === "starting" && !preview.url) {
		await new Promise((r) => setTimeout(r, 150));
	}

	return preview;
}

export async function startProjectPreview(input: {
	cwd: string;
	mode?: PreviewMode;
	command?: string;
	staticRoot?: string;
	entryFile?: string;
	port?: number;
}): Promise<ProjectPreviewState> {
	const cwd = resolve(input.cwd);
	const existing = previewsByCwd.get(cwd);
	if (existing) {
		await stopManagedResources(existing);
		previewsByCwd.delete(cwd);
	}

	const detected = await detectProjectPreview(cwd);
	const mode: PreviewMode = input.mode ?? detected.suggestedMode;
	let preview: ManagedPreview;

	if (mode === "command") {
		const cmd = input.command?.trim() || detected.suggestedCommand;
		if (!cmd) throw new Error("未检测到可执行的开发启动脚本，请切换到静态预览或手动输入命令");
		preview = await startCommandPreviewServer(cwd, cmd);
	} else {
		preview = await startStaticPreviewServer(
			cwd,
			input.staticRoot,
			input.entryFile ?? detected.entryFile ?? "index.html",
			input.port,
		);
	}

	previewsByCwd.set(cwd, preview);
	return serializePreview(cwd, preview);
}

export async function startPreviewTunnel(input: {
	cwd: string;
	targetUrl?: string;
}): Promise<ProjectPreviewState> {
	const cwd = resolve(input.cwd);
	let preview = previewsByCwd.get(cwd);
	const rawTarget = input.targetUrl?.trim() || preview?.url;
	if (!rawTarget) {
		throw new Error("请先启动本地预览服务或输入有效的本地预览地址（如 http://127.0.0.1:5173）");
	}
	const { port, normalizedUrl } = parseLoopbackTarget(rawTarget);

	if (!preview) {
		preview = {
			cwd,
			mode: "command",
			status: "running",
			url: normalizedUrl,
			port,
			startedAt: Date.now(),
			logs: [],
			sseClients: new Set(),
		};
		previewsByCwd.set(cwd, preview);
	}

	if (preview.tunnel) {
		killProcessTree(preview.tunnel.child);
		preview.tunnel = undefined;
	}

	const cloudflaredBin = findCloudflaredBinary();
	const provider: "cloudflared" | "localhost.run" = cloudflaredBin ? "cloudflared" : "localhost.run";
	const tunnelState: PreviewTunnelState = {
		status: "starting",
		provider,
		targetUrl: normalizedUrl,
		startedAt: Date.now(),
	};

	const child = cloudflaredBin
		? spawn(cloudflaredBin, ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		})
		: spawn(
			"/usr/bin/ssh",
			[
				"-T",
				"-o", "StrictHostKeyChecking=no",
				"-o", "UserKnownHostsFile=/dev/null",
				"-o", "ExitOnForwardFailure=yes",
				"-o", "ServerAliveInterval=25",
				"-o", "ServerAliveCountMax=3",
				"-R", `80:127.0.0.1:${port}`,
				"nokey@localhost.run",
			],
			{
				cwd,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

	preview.tunnel = { child, state: tunnelState };
	pushLog(preview, "system", `正在通过 ${provider} 为 ${normalizedUrl} 建立临时公网 HTTPS 隧道…`);

	const onOutput = (stream: "stdout" | "stderr", chunk: Buffer) => {
		const text = chunk.toString("utf8");
		pushLog(preview!, stream, `[tunnel:${provider}] ${text}`);
		if (!tunnelState.publicUrl) {
			const found = extractTunnelPublicUrl(text);
			if (found) {
				tunnelState.publicUrl = found;
				tunnelState.status = "running";
				pushLog(preview!, "system", `公网在线预览链接已就绪：${found}`);
			}
		}
	};

	child.stdout?.on("data", (chunk: Buffer) => onOutput("stdout", chunk));
	child.stderr?.on("data", (chunk: Buffer) => onOutput("stderr", chunk));

	child.on("error", (err) => {
		tunnelState.status = "error";
		tunnelState.error = `隧道启动失败：${err.message}`;
		pushLog(preview!, "stderr", tunnelState.error);
	});

	child.on("exit", (code) => {
		if (tunnelState.status === "starting" && !tunnelState.publicUrl) {
			tunnelState.status = "error";
			tunnelState.error = provider === "localhost.run"
				? "内置 SSH 临时隧道未能连通（可能网络受限）；建议安装 cloudflared（brew install cloudflared）后重试"
				: `cloudflared 隧道意外退出 (exit ${code ?? "?"})`;
			pushLog(preview!, "stderr", tunnelState.error);
		} else if (tunnelState.status === "running") {
			tunnelState.status = "idle";
			tunnelState.publicUrl = undefined;
			pushLog(preview!, "system", "临时公网隧道已断开。");
		}
	});

	// Wait up to 8s for tunnel URL to arrive
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && tunnelState.status === "starting" && !tunnelState.publicUrl) {
		await new Promise((r) => setTimeout(r, 200));
	}

	return serializePreview(cwd, preview);
}

export async function stopPreviewTunnel(rawCwd: string): Promise<ProjectPreviewState> {
	const cwd = resolve(rawCwd);
	const preview = previewsByCwd.get(cwd);
	if (!preview) return serializePreview(cwd);
	if (preview.tunnel) {
		killProcessTree(preview.tunnel.child);
		preview.tunnel = undefined;
		pushLog(preview, "system", "已关闭公网分享隧道。");
	}
	return serializePreview(cwd, preview);
}

/** Tear down every managed preview server and public tunnel cleanly on daemon shutdown. */
export async function disposeAllPreviews(): Promise<void> {
	const all = [...previewsByCwd.values()];
	previewsByCwd.clear();
	await Promise.all(all.map((p) => stopManagedResources(p).catch(() => undefined)));
}
