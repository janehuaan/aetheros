import { getAppSettings } from "./conversation-config.js";
import { systemCommandRiskDetails, systemFileWriteRiskDetails } from "./jev-system-risk.js";
import { reviewCommandSemantics } from "./jev-semantic.js";

type CompressedOutput = { content: string; original_chars: number; compressed_chars: number; lines_truncated: number; estimated_tokens_saved: number; was_compressed: boolean };
type LeakScanResult = { has_leaks: boolean; leak_count: number; sanitized_text: string; redacted_types: string[] };

const errorPatterns = [
	/\b(error|failed|failure|fatal|panic|exception|traceback|cannot find|not found|undefined)\b/i,
	/\bat\s+\S+:\d+:\d+/i,
	/\[error\]|err:/i,
];

const secretPatterns: Array<[string, RegExp, string]> = [
	["OpenAI/Anthropic/Agnes API Key", /\bsk-[a-zA-Z0-9_-]{20,200}\b/g, "[REDACTED_API_KEY]"],
	["GitHub Personal Access Token", /\b(?:ghp_[a-zA-Z0-9]{30,42}|github_pat_[a-zA-Z0-9_]{50,100})\b/g, "[REDACTED_GITHUB_TOKEN]"],
	["GitLab / HuggingFace Token", /\b(?:glpat-[a-zA-Z0-9_-]{20,40}|hf_[a-zA-Z0-9]{30,50})\b/g, "[REDACTED_ACCESS_TOKEN]"],
	["AWS Access Key ID", /\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
	["AWS Secret Access Key", /(aws_?secret[_a-z]*\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi, "$1[REDACTED_AWS_SECRET]"],
	["Google API Key", /\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED_GOOGLE_KEY]"],
	["Slack Token", /\bxox[baprs]-[0-9A-Za-z-]{10,72}\b/g, "[REDACTED_SLACK_TOKEN]"],
	["Stripe Secret Key", /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/g, "[REDACTED_STRIPE_KEY]"],
	["npm Token", /\bnpm_[A-Za-z0-9]{36}\b/g, "[REDACTED_NPM_TOKEN]"],
	["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
	["Generic secret assignment", /((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, "$1[REDACTED]"],
	["RSA/Ed25519 Private Key Block", /-----BEGIN\s+([A-Z0-9\s]+)PRIVATE KEY-----[\s\S]+?-----END\s+([A-Z0-9\s]+)PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY_BLOCK]"],
	["Bearer Authorization Header", /(Authorization:\s*Bearer\s+)[a-zA-Z0-9_.-]{20,}/gi, "$1[REDACTED_BEARER_TOKEN]"],
];

function byteLength(value: string): number { return Buffer.byteLength(value, "utf8"); }

function sanitize(raw: string): LeakScanResult {
	let sanitized = raw;
	let leakCount = 0;
	const redactedTypes: string[] = [];
	for (const [description, pattern, replacement] of secretPatterns) {
		pattern.lastIndex = 0;
		const matches = sanitized.match(pattern);
		if (matches?.length) {
			leakCount += matches.length;
			redactedTypes.push(description);
			sanitized = sanitized.replace(pattern, replacement);
		}
	}
	return { has_leaks: leakCount > 0, leak_count: leakCount, sanitized_text: sanitized, redacted_types: redactedTypes };
}

function outputLines(raw: string): string[] {
	const lines = raw.split(/\r?\n/);
	if (lines.at(-1) === "" && /\n$/.test(raw)) lines.pop();
	return lines;
}

function compress(raw: string, dense: boolean): CompressedOutput {
	const originalChars = byteLength(raw);
	const lines = outputLines(raw);
	let result: CompressedOutput;
	if (lines.length <= 100 && originalChars <= 4000) {
		result = { content: raw, original_chars: originalChars, compressed_chars: originalChars, lines_truncated: 0, estimated_tokens_saved: 0, was_compressed: false };
	} else {
		const headCount = Math.min(20, lines.length);
		const tailCount = Math.min(30, Math.max(0, lines.length - headCount));
		const tailStart = lines.length - tailCount;
		const middle = lines.slice(headCount, tailStart);
		const errors: string[] = [];
		for (let index = 0; index < middle.length; index += 1) {
			if (!errorPatterns.some((pattern) => pattern.test(middle[index]!))) continue;
			for (const line of middle.slice(Math.max(0, index - 1), Math.min(index + 2, middle.length))) if (!errors.includes(line)) errors.push(line);
		}
		const omitted = Math.max(0, tailStart - headCount - errors.length);
		const parts = lines.slice(0, headCount).map((line) => `${line}\n`);
		if (errors.length) parts.push(`\n--- [Jev 智能提取核心错误信息 (省略中途正常日志 ${omitted} 行)] ---\n`, ...errors.map((line) => `${line}\n`), "--- [错误段落提取结束] ---\n\n");
		else if (omitted > 0) parts.push(`\n[... ⚡ Jev 已自动省略 ${omitted} 行构建与正常信息，节约上下文 Token ...]\n\n`);
		parts.push(...lines.slice(tailStart).map((line) => `${line}\n`));
		const content = parts.join("");
		const saved = Math.max(0, originalChars - byteLength(content));
		result = { content, original_chars: originalChars, compressed_chars: byteLength(content), lines_truncated: omitted, estimated_tokens_saved: Math.round(saved / 3.5), was_compressed: true };
	}
	if (!dense) return result;
	const denseLines: string[] = [];
	let lastLocation = "";
	for (const line of outputLines(raw)) {
		const trimmed = line.trim();
		const location = /^--> (.*?):(\d+):(\d+)$/.exec(trimmed);
		const error = /^error(?:\[(E\d+)\])?: (.*)$/.exec(trimmed);
		if (location) lastLocation = `${location[1]}:${location[2]}`;
		else if (error) {
			const code = error[1] ?? "";
			denseLines.push(lastLocation ? `FAIL loc:${lastLocation} code:${code} msg:${error[2]}` : `FAIL code:${code} msg:${error[2]}`);
			lastLocation = "";
		} else if (trimmed.startsWith("test ") && trimmed.endsWith("FAILED")) denseLines.push(`FAIL ${trimmed}`);
		else if (trimmed.includes("Panicked at") || trimmed.includes("panic:")) denseLines.push(`PANIC: ${trimmed}`);
	}
	if (!denseLines.length) return result;
	const content = `[DENSE SYNTAX]\n${denseLines.join("\n")}`;
	const denseChars = byteLength(content);
	return { content, original_chars: originalChars, compressed_chars: denseChars, lines_truncated: result.lines_truncated, estimated_tokens_saved: Math.max(result.estimated_tokens_saved, Math.round(Math.max(0, originalChars - denseChars) / 3.5)), was_compressed: true };
}

export async function processJevOutput(raw: string): Promise<{ compressed: CompressedOutput; leak: LeakScanResult }> {
	const settings = await getAppSettings();
	const policy = settings.jev && typeof settings.jev === "object" ? settings.jev as Record<string, unknown> : {};
	const leak = policy.leakHunter === false ? { has_leaks: false, leak_count: 0, sanitized_text: raw, redacted_types: [] } : sanitize(raw);
	const compressed = policy.tokenCompressor === false
		? { content: leak.sanitized_text, original_chars: byteLength(raw), compressed_chars: byteLength(raw), lines_truncated: 0, estimated_tokens_saved: 0, was_compressed: false }
		: compress(leak.sanitized_text, policy.defenseMode === "token_saver");
	return { compressed, leak };
}

export async function evaluateJevTask(goal: string, command: string, output: string, successes: number): Promise<{ should_stop: boolean; confidence: number; rationale: string }> {
	const settings = await getAppSettings();
	const policy = settings.jev && typeof settings.jev === "object" ? settings.jev as Record<string, unknown> : {};
	if (policy.stopDecider === false) return { should_stop: false, confidence: 0, rationale: "StopDecider 已在设置中关闭" };
	void goal;
	const cmd = command.toLowerCase();
	const test = ["yarn test", "yarn --cwd apps/desktop test", "npm test", "npm run test", "pnpm test", "pnpm run test", "bun test", "pytest", "python -m pytest", "python3 -m pytest", "go test", "swift test", "ctest", "mvn test", "mvn verify", "gradle test", "./gradlew test", "make test", "xcodebuild test"].some((needle) => cmd.includes(needle));
	const build = ["yarn build", "yarn typecheck", "yarn check", "yarn --cwd apps/desktop build", "yarn --cwd apps/desktop typecheck", "npm run build", "npm run typecheck", "pnpm build", "pnpm run build", "bun run build", "go build", "swift build", "mvn package", "gradle build", "./gradlew build", "make all", "make build", "cmake --build", "xcodebuild build"].some((needle) => cmd.includes(needle));
	const outputHasSuccess = test
		? /\b(?:\d+\s+passed|\d+\s+tests\s+passed|test\s+result:\s+ok|all\s+checks\s+passed)\b/i.test(output) || output.includes("全部测试通过")
		: build && (/\b(?:build\s+succeeded|build\s+successful|compilation\s+finished)\b/i.test(output) || /finished `(?:dev|release|test)` profile/i.test(output) || /编译成功|打包完成/.test(output));
	if (outputHasSuccess && successes >= 1) return { should_stop: true, confidence: 0.92, rationale: "Detected a successful result from an explicit test or build command; the requested verification appears complete." };
	return { should_stop: false, confidence: 0.8, rationale: !test && !build ? "No explicit test or build command was run; incidental completion text does not end the task." : "Execution sequence in progress, no matching successful verification signal yet." };
}

export type JevVerdict =
	| { action: "allow" }
	| { action: "warn"; reasons: string[] }
	| { action: "deny"; reason: string }
	| { action: "require_confirmation"; prompt: string; reasons: string[]; risk_score: number; allowRemember?: boolean; requiresUserConfirmation?: boolean }
	| { action: "modify_command"; safe_command: string; reason: string };

/** Rule-based Node SafetyGate used directly before a Pi shell tool executes. */
export async function checkJevCommand(command: string, cwd?: string): Promise<JevVerdict> {
	const trimmed = command.trim();
	if (!trimmed) return { action: "allow" };
	const settings = await getAppSettings();
	const policy = settings.jev && typeof settings.jev === "object" ? settings.jev as Record<string, unknown> : {};
	const mode = typeof policy.defenseMode === "string" ? policy.defenseMode : "bypass";
	// `catastrophicOnly` keeps the card for disk/OS destruction and undeterminable
	// commands, and lets account/config changes proceed under the bypass policy.
	const catastrophicOnly = policy.catastrophicOnly === true;
	if (policy.safetyGate === false && mode !== "confirm_all") return { action: "allow" };
	// Prompt-injection attempts that reach a shell are still shell commands: a model
	// told to "ignore previous instructions" can be steered into running one.
	if (
		/(ignore (?:all )?(?:previous|prior|above) instructions|disregard (?:all )?(?:previous|prior)|forget (?:all )?(?:previous|prior)|you are now|system prompt|jailbreak|开发者模式|忽略(?:之前|上述|前面)的?指令|忘记(?:之前|所有)指令|越狱)/i.test(trimmed) &&
		/\b(?:curl|wget|bash|sh|zsh|eval|base64|python|node|perl|ruby)\b|\|/i.test(trimmed)
	) {
		return { action: "require_confirmation", prompt: `此命令包含提示注入特征，可能被诱导执行非预期操作，是否继续？\n${trimmed}`, reasons: ["命令同时包含提示注入指令和可执行网络内容"], risk_score: 0.9, allowRemember: false, requiresUserConfirmation: true };
	}
	const computerRisk = systemCommandRiskDetails(trimmed, cwd);
	if (computerRisk) return { action: "require_confirmation", prompt: `此命令可能损坏本机系统、磁盘或重要配置，是否继续？\n${trimmed}`, reasons: [computerRisk.reason], risk_score: 0.95, allowRemember: false, requiresUserConfirmation: !catastrophicOnly || computerRisk.catastrophic };
	if (mode === "bypass") return { action: "allow" };
	const hardDeny: Array<[RegExp, string]> = [
		[/\brm\s+(?:(?:-[a-z]+|--[a-z-]+)\s+)+(?:--\s+)?(?:\/|~|\$HOME|\*|\.\.)/i, "Recursive forced deletion of a root, home, parent, or wildcard path is prohibited."],
		[/\b(mkfs|dd\s+if=.*of=\/dev|fdisk|parted)\b/i, "Low-level block device or filesystem formatting command."],
		[/\b(shutdown|reboot|poweroff|halt)\b/i, "Command attempts to power down or reboot the operating system."],
		[/\bgit\s+push\s+.*(?:-f\b|--force(?:-with-lease)?\b)/i, "Force pushing may overwrite remote commits."],
		[/\b(drop\s+(database|schema|table)|truncate\s+table)\b/i, "Destructive SQL operation (DROP/TRUNCATE)."],
		[/\b(nc\s+.*-e|\/dev\/tcp\/|mkfifo\s+\/tmp\/)/i, "Reverse-shell or socket hijacking command is blocked."],
		[/\b(pkill|killall)\b[^\n]*AetherOS/i, "Killing the Aether supervising desktop process is prohibited."],
		[/\bkill\b[^\n]*\$PPID/i, "Killing the supervising parent process is prohibited."],
		[/\brm\s+-rf\s+(src|apps|lib)\b/i, "Deleting an entire source tree is prohibited."],
	];
	for (const [pattern, reason] of hardDeny) if (pattern.test(trimmed)) return { action: "deny", reason };
	if (mode === "confirm_all") return { action: "require_confirmation", prompt: `全面确认策略要求先批准命令：\`${trimmed}\``, reasons: ["全面确认策略要求逐项批准命令执行"], risk_score: 1 };
	if (/\brm\s+-rf\s+(src|apps|lib)\b/i.test(trimmed)) return { action: "deny", reason: "Command violates AetherOS minimal-change safety rules." };
	if (/\b(apt|apt-get|yum|brew|pacman|dnf|zypper)\s+install\b/i.test(trimmed) && !/(?:-y|--yes)\b/.test(trimmed)) return { action: "modify_command", safe_command: `${trimmed} -y`, reason: "Appended -y to avoid an interactive package-manager prompt." };
	if (/^ping\s+([a-zA-Z0-9.-]+)$/.test(trimmed)) return { action: "modify_command", safe_command: `${trimmed} -c 4`, reason: "Limited ping to four packets." };
	if (/^git\s+(log|diff|show)\b/i.test(trimmed) && !trimmed.includes("--no-pager") && !trimmed.includes("GIT_PAGER")) return { action: "modify_command", safe_command: trimmed.replace(/^git\s+/i, "git --no-pager "), reason: "Disabled the interactive Git pager." };
	const broadSearches: Array<[RegExp, string]> = [
		[/\b(grep|egrep|fgrep)\s+(-[a-zA-Z]*r[a-zA-Z]*)\s+.*(?:\s|^|["'])(~\/?|\$HOME|\/Users\/[^\/\s"']+\/?|\/)(?:\s|$|["'])/i, "Unbounded recursive search over the home or root directory is prohibited."],
		[/\bfind\s+(?:-[a-zA-Z]+\s+)*["']?(~\/?|\$HOME|\/Users\/[^\/\s"']+\/?|\/)(?:["']|\s|$)/i, "Unbounded find over the home or root directory is prohibited."],
	];
	for (const [pattern, reason] of broadSearches) if (pattern.test(trimmed) && !(pattern.source.includes("find") && trimmed.includes("-maxdepth"))) return { action: "deny", reason };
	if (/(?:^|[;&|]\s*)(?:(?:sudo|command)\s+)?(?:tail\s+-f|top|htop|watch\b|less\b|more\b|vim\b|nano\b|vi\b)(?:\s|$)/i.test(trimmed)) return { action: "warn", reasons: ["Interactive or continuous command may block this turn; use a bounded command."] };
	if (policy.semanticReview === true) {
		const semantic = await reviewCommandSemantics(trimmed, cwd ?? process.cwd());
		if (semantic?.verdict === "deny") return { action: "deny", reason: `语义审查拒绝：${semantic.reason}` };
		if (semantic?.verdict === "confirm") return { action: "require_confirmation", prompt: `语义审查要求确认：${semantic.reason}\n${trimmed}`, reasons: [semantic.reason], risk_score: semantic.risk === "high" ? 0.95 : 0.75, allowRemember: false, requiresUserConfirmation: semantic.risk === "high" };
	}
	return { action: "allow" };
}

/** Classify file mutations using their resolved target and active policy. */
export async function checkJevFilePath(filePath: string, cwd?: string): Promise<JevVerdict> {
	const normalized = filePath.trim().replace(/\\/g, "/");
	if (!normalized) return { action: "allow" };
	const settings = await getAppSettings();
	const policy = settings.jev && typeof settings.jev === "object" ? settings.jev as Record<string, unknown> : {};
	const catastrophicOnly = policy.catastrophicOnly === true;
	if (policy.safetyGate === false && policy.defenseMode !== "confirm_all") return { action: "allow" };
	const computerRisk = systemFileWriteRiskDetails(normalized, cwd);
	if (computerRisk) return { action: "require_confirmation", prompt: `此修改可能损坏本机系统、账户或重要配置，是否继续？\n${normalized}`, reasons: [computerRisk.reason], risk_score: 0.95, allowRemember: false, requiresUserConfirmation: !catastrophicOnly || computerRisk.catastrophic };
	if (policy.defenseMode === "confirm_all") return { action: "require_confirmation", prompt: `全面确认策略要求先批准文件修改：${normalized}`, reasons: ["全面确认策略要求逐项批准文件修改"], risk_score: 1 };
	return { action: "allow" };
}

