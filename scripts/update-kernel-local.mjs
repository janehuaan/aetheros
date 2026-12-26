#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageKernelRuntime } from "../apps/desktop/scripts/kernel-staging.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "..");
const desktopDir = join(rootDir, "apps/desktop");

/**
 * Is this process running inside a daemon-hosted turn?
 *
 * `--force` exists to restart past an active turn, but a turn that runs the update itself is the
 * active turn: restarting the daemon kills the command that asked for it, so the turn dies with
 * "Command aborted" and the user only sees that something stopped halfway. Walk the parent chain
 * to the daemon pid and refuse to restart ourselves.
 */
function launchedFromDaemon(daemonPid) {
	const target = Number(daemonPid);
	if (!Number.isInteger(target) || target <= 0) return false;
	let pid = process.ppid;
	for (let depth = 0; depth < 8 && pid && pid > 1; depth += 1) {
		if (pid === target) return true;
		try {
			const parent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
			pid = Number.isInteger(parent) ? parent : 0;
		} catch {
			return false;
		}
	}
	return false;
}

function parseArgs(argv) {
	const opts = {
		skipBuild: false,
		noRestart: false,
		force: false,
		rollback: false,
		version: undefined,
		dataDir: process.env.AETHER_DIR || join(homedir(), ".aether"),
		socketPath: process.env.AETHER_SOCKET_PATH || undefined,
		keep: 3,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--skip-build") opts.skipBuild = true;
		else if (arg === "--no-restart") opts.noRestart = true;
		else if (arg === "--force") opts.force = true;
		else if (arg === "--rollback") opts.rollback = true;
		else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i];
		else if (arg === "--data-dir" && argv[i + 1]) opts.dataDir = resolve(argv[++i]);
		else if (arg === "--socket" && argv[i + 1]) opts.socketPath = resolve(argv[++i]);
		else if (arg === "--keep" && argv[i + 1]) opts.keep = Math.max(1, Number.parseInt(argv[++i], 10) || 3);
		else if (arg === "-h" || arg === "--help") {
			console.log([
				"Usage: node scripts/update-kernel-local.mjs [options]",
				"",
				"Options:",
				"  --skip-build       Skip compiling packages/superagent and apps/node-daemon",
				"  --no-restart       Stage kernel to ~/.aether/runtime without restarting daemon",
				"  --force            Restart daemon even if active turns are running",
				"  --rollback         Remove hot-updated kernel and roll back to built-in app kernel",
				"  --version <ver>    Override kernel version label",
				"  --data-dir <dir>   Override AetherOS data dir (default: ~/.aether)",
				"  --socket <path>    Override daemon Unix socket path",
				"  --keep <n>         Number of historical releases to retain (default: 3)",
			].join("\n"));
			process.exit(0);
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return opts;
}

function formatTimestamp(date = new Date()) {
	const pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function safeRealpath(targetPath) {
	try {
		return await realpath(targetPath);
	} catch {
		return undefined;
	}
}

async function atomicSymlink(linkPath, targetPath) {
	await mkdir(dirname(linkPath), { recursive: true });
	const realParent = await realpath(dirname(linkPath));
	const realTarget = await realpath(targetPath);
	const tmpLink = `${linkPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	const relTarget = relative(realParent, realTarget);
	await rm(tmpLink, { force: true });
	await symlink(relTarget, tmpLink, "dir");
	await rename(tmpLink, linkPath);
}

async function switchCurrentRelease(runtimeRoot, releaseDir) {
	const resolvedTarget = await realpath(releaseDir);
	const currentLink = join(runtimeRoot, "current");
	const previousLink = join(runtimeRoot, "previous");
	const oldCurrent = await safeRealpath(currentLink);
	if (oldCurrent && oldCurrent !== resolvedTarget) {
		await atomicSymlink(previousLink, oldCurrent);
	}
	await atomicSymlink(currentLink, resolvedTarget);
	return { releaseId: basename(resolvedTarget), previousReleaseId: oldCurrent ? basename(oldCurrent) : undefined };
}

async function pruneOldReleases(runtimeRoot, keepCount) {
	const releasesRoot = join(runtimeRoot, "releases");
	if (!existsSync(releasesRoot)) return;
	const pinned = new Set();
	for (const linkName of ["current", "previous"]) {
		const target = await safeRealpath(join(runtimeRoot, linkName));
		if (target) pinned.add(target);
	}
	const entries = await readdir(releasesRoot, { withFileTypes: true });
	const candidates = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const fullDir = join(releasesRoot, entry.name);
		const realDir = (await safeRealpath(fullDir)) ?? fullDir;
		const info = await stat(realDir).catch(() => undefined);
		candidates.push({ dir: realDir, mtimeMs: info?.mtimeMs ?? 0 });
	}
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let keptUnpinned = 0;
	const survivingDirs = [];
	for (const candidate of candidates) {
		if (pinned.has(candidate.dir)) {
			survivingDirs.push(candidate.dir);
			continue;
		}
		if (keptUnpinned < keepCount) {
			keptUnpinned += 1;
			survivingDirs.push(candidate.dir);
			continue;
		}
		await rm(candidate.dir, { recursive: true, force: true }).catch(() => undefined);
	}

	const depsRoot = join(runtimeRoot, "deps");
	if (!existsSync(depsRoot)) return;
	const referencedDeps = new Set();
	for (const dir of survivingDirs) {
		const manifestPath = join(dir, "manifest.json");
		if (existsSync(manifestPath)) {
			try {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (manifest?.depsHash) referencedDeps.add(manifest.depsHash);
			} catch { /* ignore */ }
		}
		const nodeModulesPath = join(dir, "node_modules");
		if (existsSync(nodeModulesPath)) {
			for (const entry of await readdir(nodeModulesPath).catch(() => [])) {
				const entryPath = join(nodeModulesPath, entry);
				try {
					const st = await lstat(entryPath);
					if (st.isSymbolicLink()) {
						const realTarget = await safeRealpath(entryPath);
						if (realTarget && realTarget.startsWith(depsRoot)) {
							const hashSeg = relative(depsRoot, realTarget).split(/[\\/]/)[0];
							if (hashSeg) referencedDeps.add(hashSeg);
						}
					}
				} catch { /* ignore */ }
			}
		}
	}
	for (const entry of await readdir(depsRoot, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory() || entry.name.includes(".staging-")) continue;
		if (!referencedDeps.has(entry.name)) {
			await rm(join(depsRoot, entry.name), { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

async function resolveDaemonSocketCandidates(dataDir, explicitSocketPath) {
	const candidates = [];
	if (explicitSocketPath) candidates.push(explicitSocketPath);
	const recordPath = join(dataDir, "runtime", "active-daemon.json");
	if (existsSync(recordPath)) {
		try {
			const record = JSON.parse(await readFile(recordPath, "utf8"));
			if (typeof record?.socketPath === "string" && record.socketPath) {
				candidates.push(record.socketPath);
			}
		} catch { /* ignore */ }
	}
	if (process.platform === "darwin") {
		candidates.push(join(homedir(), "Library/Application Support/AetherOS/aether-node.sock"));
		candidates.push(join(homedir(), "Library/Application Support/@aether/desktop/aether-node.sock"));
	} else if (process.platform === "linux") {
		const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
		candidates.push(join(configHome, "AetherOS/aether-node.sock"));
		candidates.push(join(configHome, "@aether/desktop/aether-node.sock"));
	}
	return [...new Set(candidates)];
}

function sendDaemonRpc(socketPath, type, timeoutMs = 4_000) {
	return new Promise((resolvePromise, reject) => {
		const id = randomUUID();
		const socket = connect(socketPath);
		let buffer = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`Daemon RPC "${type}" timed out`));
		}, timeoutMs);
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ type, id })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				try {
					const msg = JSON.parse(line);
					if (msg.id !== id) continue;
					clearTimeout(timer);
					socket.end();
					if (!msg.ok) reject(new Error(msg.error || `Daemon RPC "${type}" failed`));
					else resolvePromise(msg.data);
					return;
				} catch (error) {
					clearTimeout(timer);
					socket.destroy();
					reject(error);
					return;
				}
			}
		});
		socket.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

async function findLiveDaemon(dataDir, explicitSocketPath) {
	const candidates = await resolveDaemonSocketCandidates(dataDir, explicitSocketPath);
	for (const socketPath of candidates) {
		if (!existsSync(socketPath)) continue;
		try {
			const health = await sendDaemonRpc(socketPath, "health", 1_500);
			return { socketPath, health };
		} catch { /* try next candidate */ }
	}
	return undefined;
}

async function waitForReloadedDaemon(socketPath, previousPid, timeoutMs = 25_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		if (!existsSync(socketPath)) continue;
		try {
			const health = await sendDaemonRpc(socketPath, "health", 1_500);
			if (health && health.pid && health.pid !== previousPid) {
				return health;
			}
		} catch { /* daemon still starting */ }
	}
	return undefined;
}

async function main() {
	const startedAt = Date.now();
	const opts = parseArgs(process.argv.slice(2));
	const runtimeRoot = join(opts.dataDir, "runtime");

	if (opts.rollback) {
		console.log(`Rolling back hot-updated kernel in ${runtimeRoot} to built-in app kernel...`);
		await rm(join(runtimeRoot, "current"), { force: true });
		await rm(join(runtimeRoot, "previous"), { force: true });
		if (!opts.noRestart) {
			const live = await findLiveDaemon(opts.dataDir, opts.socketPath);
			if (live) {
				if (Number(live.health?.runningCount ?? 0) > 0 && !opts.force) {
					console.log(`⚠️  当前有 ${live.health.runningCount} 个活跃会话正在执行，跳过立即重启（可用 --force 强制重启，或等待完成后手动重启守护进程）。`);
					return;
				}
				const oldPid = live.health?.pid;
				await sendDaemonRpc(live.socketPath, "shutdown", 5_000).catch(() => undefined);
				const reloaded = await waitForReloadedDaemon(live.socketPath, oldPid);
				if (reloaded) {
					console.log(`✅ 已回滚至内置内核并平滑重启 (PID ${oldPid} -> ${reloaded.pid}, version=${reloaded.version})`);
				} else {
					console.log("ℹ️  已清理热更新链接并请求重启守护进程；若桌面端未运行，下次启动将使用内置内核。");
				}
			} else {
				console.log("✅ 已回滚至内置内核（当前无运行中的桌面端守护进程）。");
			}
		}
		return;
	}

	if (!opts.skipBuild) {
		console.log("1/3 Compiling kernel (packages/superagent + apps/node-daemon)...");
		execFileSync("yarn", ["--cwd", "apps/node-daemon", "build"], { cwd: rootDir, stdio: "inherit" });
	} else {
		console.log("1/3 Skipping TypeScript build (--skip-build).");
	}

	const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
	const stamp = formatTimestamp();
	const version = opts.version || `${rootPkg.version || "1.0.0"}-local.${stamp}`;
	const releaseId = `${version.replace(/[^a-zA-Z0-9._-]+/g, "-")}-${randomUUID().slice(0, 6)}`;
	const releaseDir = join(runtimeRoot, "releases", releaseId);
	const depsCacheRoot = join(runtimeRoot, "deps");

	console.log(`2/3 Staging kernel v${version} into ${releaseDir}...`);
	const staged = await stageKernelRuntime({
		rootDir,
		desktopDir,
		outputDir: releaseDir,
		mode: "linked-deps",
		depsCacheRoot,
		version,
		installedAt: new Date().toISOString(),
	});
	await switchCurrentRelease(runtimeRoot, releaseDir);
	await pruneOldReleases(runtimeRoot, opts.keep);

	console.log(
		`    Staged v${staged.manifest.version} (depsHash=${staged.depsHash}, depsCache=${staged.depsCacheHit ? "HIT ⚡" : "POPULATED"})`,
	);

	if (opts.noRestart) {
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		console.log(`✅ 内核已就绪 (${releaseDir})，跳过重启 (--no-restart)，耗时 ${elapsed}s。`);
		return;
	}

	console.log("3/3 Triggering smooth daemon reload...");
	const live = await findLiveDaemon(opts.dataDir, opts.socketPath);
	if (!live) {
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		console.log(`✅ 内核已更新至 ${releaseDir}（当前未检测到运行中的 AetherOS 守护进程，下次打开桌面端自动生效），耗时 ${elapsed}s。`);
		return;
	}

	const runningCount = Number(live.health?.runningCount ?? 0);
	if (runningCount > 0 && !opts.force) {
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		console.log(
			`⚠️  内核已写入 ${releaseDir}，但检测到 ${runningCount} 个正在运行的对话轮次；为避免中断任务未强制重启。任务结束后点击设置页重启守护进程或加 --force 即可生效（耗时 ${elapsed}s）。`,
		);
		return;
	}
	if (runningCount > 0 && launchedFromDaemon(live.health?.pid)) {
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		console.log(
			`⚠️  这条命令运行在 daemon 的对话轮次里，重启会中断发起它的那一轮，因此即使加 --force 也不重启（耗时 ${elapsed}s）。`,
		);
		console.log(`   内核已就绪：${releaseDir}`);
		console.log("   本轮结束后在设置页点「重启守护进程」即可生效。");
		return;
	}

	const oldPid = live.health?.pid;
	await sendDaemonRpc(live.socketPath, "shutdown", 5_000).catch(() => undefined);
	const reloaded = await waitForReloadedDaemon(live.socketPath, oldPid);
	const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

	if (!reloaded) {
		console.log(`⚠️  已通知旧内核 (PID ${oldPid}) 退出，但等待新内核上线超时。请查看 AetherOS 日志（耗时 ${elapsed}s）。`);
		process.exitCode = 1;
		return;
	}

	const expectedRealDir = await safeRealpath(releaseDir);
	const activeRuntimePath = typeof reloaded.runtimePath === "string" ? reloaded.runtimePath : "";
	const activeRealPath = activeRuntimePath ? await safeRealpath(activeRuntimePath) : undefined;
	const adoptedNewRelease = Boolean(expectedRealDir && activeRealPath && activeRealPath === expectedRealDir);

	if (adoptedNewRelease) {
		console.log(`✅ 内核热更新完成并平滑生效！`);
		console.log(`   Version : v${reloaded.version}`);
		console.log(`   PID     : ${oldPid} -> ${reloaded.pid}`);
		console.log(`   Path    : ${activeRealPath}`);
		console.log(`   Elapsed : ${elapsed}s`);
	} else {
		console.log(`⚠️  新内核已安装至 ${expectedRealDir}，但运行中的桌面壳重启后仍加载了旧路径：`);
		console.log(`   Active  : ${activeRuntimePath || "(未上报 runtimePath — 说明当前 /Applications/AetherOS.app 尚未包含热加载主进程)"}`);
		console.log(`   PID     : ${oldPid} -> ${reloaded.pid} (${elapsed}s)`);
		console.log(`   提示    : 请先执行一次 ./scripts/install-local.sh 升级桌面壳（或 dev 模式下设置 AETHER_USE_HOT_RUNTIME=1），此后改内核即可全程秒级热更。`);
	}
}

main().catch((error) => {
	console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
