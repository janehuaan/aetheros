import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parse } from "shell-quote";

const systemRoots = ["/etc", "/private/etc", "/System", "/Library", "/boot", "/dev", "/var/root", "/private/var/root", "/usr", "/bin", "/sbin"];
const homeConfiguration = [".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/gcloud", "Library/LaunchAgents", ".bashrc", ".zshrc", ".bash_profile", ".zprofile", ".profile"];
const outputDevices = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"]);
const fileTargetFields = new Set(["path", "filePath", "file_path", "destination", "target", "targetPath", "target_path", "directory"]);

function within(root: string, target: string): boolean {
	const path = relative(root, target);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function targetPath(value: string, cwd: string, unlink = false): string {
	const expanded = value.replace(/^~(?=$|\/)/, homedir());
	const path = resolve(cwd, expanded.replace(/[*?\[].*$/, "") || ".");
	try {
		if (unlink && lstatSync(path).isSymbolicLink() && !expanded.endsWith("/")) return path;
		return realpathSync.native(path);
	} catch {
		let parent = dirname(path);
		while (parent !== dirname(parent)) {
			try { return resolve(realpathSync.native(parent), relative(parent, path)); }
			catch { parent = dirname(parent); }
		}
		return path;
	}
}

/**
 * A system risk plus whether it can destroy the disk/OS itself. The
 * `catastrophicOnly` approval policy auto-allows the non-catastrophic class
 * (account configuration) and still stops for disk, OS, or undeterminable targets.
 */
export type SystemRiskDetails = { reason: string; catastrophic: boolean };

/** Paths whose mutation can change operating-system behavior or account authentication. */
function systemPathRiskDetails(path: string, output = false): SystemRiskDetails | undefined {
	if (output && outputDevices.has(path)) return undefined;
	const home = targetPath(homedir(), process.cwd());
	if ([home, "/Users", "/home"].includes(path)) return { reason: "此操作会修改用户主目录或账户目录本身。", catastrophic: true };
	if (path === resolve(path, "..") || systemRoots.some((root) => within(root, path))) return { reason: "此操作会修改系统目录或设备文件，可能破坏计算机系统。", catastrophic: true };
	if (homeConfiguration.some((name) => within(resolve(home, name), path))) return { reason: "此操作会修改用户认证、登录启动或系统服务配置。", catastrophic: false };
	return undefined;
}

export function systemFileWriteRiskDetails(value: string, cwd = process.cwd()): SystemRiskDetails | undefined {
	return systemPathRiskDetails(targetPath(value, cwd), true);
}

export function systemFileWriteRisk(value: string, cwd = process.cwd()): string | undefined {
	return systemFileWriteRiskDetails(value, cwd)?.reason;
}

/** Explicit local file targets let project-only MCP mutations use the low-risk policy. */
export function hasOnlyProjectFileTargets(args: unknown, cwd: string): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const paths = Object.entries(args).filter(([key, value]) => fileTargetFields.has(key) && typeof value === "string").map(([, value]) => value as string);
	const root = targetPath(cwd, process.cwd());
	return paths.length > 0 && paths.every((path) => within(root, targetPath(path, cwd)));
}

/** Inspect explicit command and file-target fields exposed by external tool protocols. */
export function systemToolArgumentsRisk(args: unknown, cwd: string, mutatesFiles: boolean): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	for (const [key, value] of Object.entries(args)) {
		if (typeof value !== "string") continue;
		if (["command", "cmd", "script"].includes(key)) {
			const risk = systemCommandRisk(value, cwd);
			if (risk) return risk;
		}
		if (mutatesFiles && fileTargetFields.has(key)) {
			const risk = systemFileWriteRisk(value, cwd);
			if (risk) return risk;
		}
	}
	return undefined;
}

function stripQuotedHereDocuments(command: string): string {
	const result: string[] = [];
	const delimiters: Array<{ value: string; tabs: boolean }> = [];
	for (const line of command.split(/\r?\n/)) {
		if (delimiters.length) {
			const delimiter = delimiters[0]!;
			if ((delimiter.tabs ? line.replace(/^\t+/, "") : line) === delimiter.value) delimiters.shift();
			continue;
		}
		result.push(line);
		for (const match of line.matchAll(/<<(-)?\s*(?:'([^']+)'|"([^"]+)")/g)) {
			let quote = "";
			let escaped = false;
			for (const character of line.slice(0, match.index)) {
				if (escaped) { escaped = false; continue; }
				if (character === "\\" && quote !== "'") { escaped = true; continue; }
				if (character === quote) quote = "";
				else if (!quote && (character === "'" || character === '"')) quote = character;
			}
			if (!quote && !escaped) delimiters.push({ value: match[2] ?? match[3]!, tabs: Boolean(match[1]) });
		}
	}
	return result.join("\n");
}

/** Inspect command words and mutation targets while leaving project-local operations to Pi. */
export function systemCommandRiskDetails(command: string, cwd = process.cwd(), depth = 0): SystemRiskDetails | undefined {
	cwd = targetPath(cwd, process.cwd());
	// Anything we cannot fully evaluate is treated as catastrophic: refusing to
	// guess is the only honest answer when a disk wipe could hide behind it.
	if (depth > 5) return { reason: "嵌套命令超过可检查深度，无法确定是否会破坏系统。", catastrophic: true };
	if (/\b(?:curl|wget)\b[^\n|]*\|\s*(?:\w+\s+)*\b(?:ba|z)?sh\b/i.test(stripQuotedHereDocuments(command))) return { reason: "此命令会把网络内容直接交给 Shell 执行，可能修改或损坏本机系统。", catastrophic: true };
	if (/\b(?:base64|xxd|openssl\s+enc)\b[^\n|]*\|\s*(?:\w+\s+)*\b(?:ba|z)?sh\b/i.test(stripQuotedHereDocuments(command))) return { reason: "命令通过解码把隐藏脚本交给 Shell 执行，可能修改或损坏本机系统。", catastrophic: true };
	if (/\b(?:eval|source|\.)\s+["']?\$\(\s*(?:curl|wget)\b/i.test(command) || /\b(?:ba|z)?sh\b\s*<\(\s*(?:curl|wget)\b/i.test(command) || /<\s*\(\s*(?:curl|wget)\b/i.test(command)) return { reason: "命令用命令替换/进程替换执行网络内容，可能修改或损坏本机系统。", catastrophic: true };
	let tokens;
	try { tokens = parse(stripQuotedHereDocuments(command).replace(/\r?\n/g, " ; "), (key) => `\0env:${key}\0`); }
	catch { return { reason: "命令语法无法解析，无法确定删除或系统修改的目标。", catastrophic: true }; }
	const environment: Record<string, string | undefined> = { ...process.env, HOME: homedir(), PWD: cwd };
	let directory = cwd;
	let directoryKnown = true;
	let words: string[] = [];
	let redirect: string | undefined;
	const expand = (word: string, env: typeof environment) => word.replace(/\0env:([A-Za-z_][A-Za-z0-9_]*)\0/g, (marker, name: string) => env[name] ?? marker);
	const inspect = (): SystemRiskDetails | undefined => {
		const env = { ...environment };
		let index = 0;
		for (;;) {
			const word = words[index];
			if (!word) break;
			const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
			if (assignment) { env[assignment[1]!] = expand(assignment[2]!, env); index += 1; continue; }
			if (!["sudo", "env", "command", "builtin", "nohup"].includes(basename(word))) break;
			index += 1;
			while (words[index]?.startsWith("-")) {
				const option = words[index++];
				if (["-u", "-g", "--user", "--group"].includes(option!)) index += 1;
			}
		}
		if (index === words.length) { Object.assign(environment, env); return undefined; }
		const executable = basename(expand(words[index] ?? "", env));
		const args = words.slice(index + 1).map((word) => expand(word, env));
		if (executable === "cd") {
			const target = args[0] === "-" ? env.OLDPWD : args[0] ?? homedir();
			directoryKnown = Boolean(target && !target.includes("\0"));
			if (directoryKnown) { directory = targetPath(target!, directory); environment.PWD = directory; }
			return undefined;
		}
		if (["sh", "bash", "zsh", "dash", "ksh"].includes(executable)) {
			const script = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
			if (script >= 0 && args[script + 1]) return systemCommandRiskDetails(args[script + 1]!, directory, depth + 1);
		}
		if (["shutdown", "reboot", "poweroff", "halt"].includes(executable)) return { reason: "此命令会关闭或重启计算机系统。", catastrophic: true };
		if (executable === "diskutil" && args.some((arg) => /^(erase|zero|partition|destroy|deleteVolume|deleteContainer|resetFusion)/i.test(arg))) return { reason: "此命令会擦除磁盘、分区或卷，可能导致整盘数据丢失。", catastrophic: true };
		if (executable === "diskpart" || executable === "format") return { reason: "此命令可格式化或重新分区磁盘。", catastrophic: true };
		if (/^(mkfs(?:\..+)?|newfs(?:_.+)?|fdisk|sfdisk|parted)$/.test(executable) && !args.some((arg) => ["-l", "--list", "--dump"].includes(arg))) {
			if (args.some((arg) => arg.startsWith("/dev/")) || args.length === 0) return { reason: "此命令会修改块设备、文件系统或分区表。", catastrophic: true };
		}
		if (executable === "dd" && args.some((arg) => /^of=\/dev\//.test(arg) && !outputDevices.has(arg.slice(3)))) return { reason: "此命令会直接覆盖磁盘设备。", catastrophic: true };
		if (["rm", "rmdir", "unlink", "chmod", "chown", "chgrp", "truncate", "tee", "mv", "cp", "install"].includes(executable)) {
			const operands = args.filter((arg) => arg && !arg.startsWith("-"));
			const destinationOption = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
			const destination = args.find((arg) => arg.startsWith("--target-directory="))?.slice("--target-directory=".length) ?? (destinationOption >= 0 ? args[destinationOption + 1] : operands.at(-1));
			const targets = ["cp", "install"].includes(executable) ? destination ? [destination] : [] : operands;
			for (const target of targets) {
				if (!directoryKnown && !isAbsolute(target)) return { reason: "命令执行目录无法确定，修改目标可能位于项目外。", catastrophic: true };
				if (target.includes("\0")) return { reason: "修改目标包含无法确定的变量，可能越出项目或影响系统。", catastrophic: true };
				const path = targetPath(target, directory, ["rm", "rmdir", "unlink", "mv"].includes(executable));
				const risk = systemPathRiskDetails(path, executable === "tee");
				if (risk) return risk;
				if (["rm", "rmdir", "unlink"].includes(executable) && !within(cwd, path)) return { reason: "删除目标位于项目外，可能破坏用户目录或其他程序的数据。", catastrophic: false };
			}
		}
		return undefined;
	};
	for (const token of [...tokens, { op: ";" as const }]) {
		if (typeof token === "object" && "comment" in token) continue;
		if (typeof token === "string" || token.op === "glob") {
			const word = typeof token === "string" ? token : token.pattern;
			if (redirect) {
				const target = expand(word, environment);
				if ([">", ">>", ">|", "&>", "&>>", "<>"].includes(redirect) && !/^\d+$/.test(target)) {
					if (!directoryKnown && !isAbsolute(target)) return { reason: "命令执行目录无法确定，写入目标可能影响系统配置。", catastrophic: true };
					if (target.includes("\0")) return { reason: "写入目标包含无法确定的变量，可能影响系统配置。", catastrophic: true };
					const risk = systemFileWriteRiskDetails(target, directory);
					if (risk) return risk;
				}
				redirect = undefined;
			} else words.push(word);
			continue;
		}
		if ([">", ">>", ">|", "&>", "&>>", "<>", ">&", "<", "<<", "<<-", "<<<"].includes(token.op)) { redirect = token.op; continue; }
		const risk = inspect();
		if (risk) return risk;
		words = [];
	}
	return undefined;
}

/** Reason-only view kept for callers that just need a human-readable risk. */
export function systemCommandRisk(command: string, cwd = process.cwd(), depth = 0): string | undefined {
	return systemCommandRiskDetails(command, cwd, depth)?.reason;
}
