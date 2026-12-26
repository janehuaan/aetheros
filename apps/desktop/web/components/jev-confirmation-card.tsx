export interface JevConfirmationRequest {
	requestId: string;
	sessionId: string;
	toolName: string;
	prompt: string;
	reasons: string[];
	arguments: unknown;
	riskScore: number;
	expiresAt: number;
	allowRemember?: boolean;
}

export interface CommandInsight {
	/** Intent segments extracted from the command's own echo markers (=== / ---). */
	phases: string[];
	/** Filesystem targets the command touches, home paths shortened to ~. */
	paths: string[];
	/** Destructive verbs found, with a short context snippet each. */
	destructive: string[];
	lineCount: number;
}

const DESTRUCTIVE_VERBS = /\b(sudo\s+)?(rm|mv|launchctl|crontab|kill|pkill|dd|mkfs|chmod|chown|shutdown|reboot|diskutil)\b/;
const PATH_NOISE = /^\/(?:dev\/null|usr\/bin\/env|bin\/(?:ba)?sh|usr\/(?:local\/)?bin)$/;
const PATH_PATTERN = /(?:~\/|\/Users\/[\w.-]+\/|\/(?:Library|tmp|etc|var|private|opt|Applications)\b)[^\s"';|)&<>]*/g;

interface FileChangeBrief {
	operation?: string;
	existed?: boolean;
	additions?: number;
	deletions?: number;
	diffPreview?: string;
	newContentHash?: string;
}

function fileChangeBrief(value: unknown): (FileChangeBrief & { path: string }) | null {
	if (value === null || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	if (typeof record.path !== "string" || typeof record.diffPreview !== "string") return null;
	return {
		path: record.path,
		operation: typeof record.operation === "string" ? record.operation : undefined,
		existed: typeof record.existed === "boolean" ? record.existed : undefined,
		additions: typeof record.additions === "number" ? record.additions : undefined,
		deletions: typeof record.deletions === "number" ? record.deletions : undefined,
		diffPreview: record.diffPreview,
		newContentHash: typeof record.newContentHash === "string" ? record.newContentHash : undefined,
	};
}

function formatRemaining(ms: number): string {
	const seconds = Math.max(0, Math.ceil(ms / 1000));
	if (seconds < 60) return `${seconds} 秒`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`;
	return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

function shortenHome(path: string): string {
	return path.replace(/^\/Users\/[^/]+/, "~").replace(/["'`,;)\]]+$/, "");
}

function collectPhases(command: string): string[] {
	const phases: string[] = [];
	for (const line of command.split("\n")) {
		const marker = line.match(/(?:===|---)\s*\[?(\d+)?\]?\s*([^=]{2,60}?)\s*(?:===|---)/);
		if (marker?.[2]) {
			const text = marker[2].trim().replace(/^[[(\d+)?\]]*\s*/, "");
			if (text && !phases.includes(text) && phases.length < 6) phases.push(text);
			continue;
		}
		const label = line.match(/echo\s+"?(---|===)\s*([^"]{2,50}?)"?\s*$/);
		if (label?.[2]) {
			const text = label[2].replace(/^-+|=+$/g, "").trim();
			if (text && !phases.includes(text) && phases.length < 6) phases.push(text);
		}
	}
	return phases;
}

function collectPaths(command: string): string[] {
	const seen = new Set<string>();
	const matches = command.match(PATH_PATTERN) ?? [];
	for (const raw of matches) {
		const path = shortenHome(raw);
		if (PATH_NOISE.test(path) || path === "~" || path.length < 3) continue;
		seen.add(path);
		if (seen.size >= 8) break;
	}
	return [...seen];
}

function collectDestructive(command: string): string[] {
	const found: string[] = [];
	for (const line of command.split("\n")) {
		if (!DESTRUCTIVE_VERBS.test(line)) continue;
		const snippet = line.trim().replace(/\s+/g, " ").slice(0, 70);
		if (snippet && !found.includes(snippet) && found.length < 4) found.push(snippet);
	}
	return found;
}

export function analyzeCommand(command: string): CommandInsight {
	const trimmed = command.trim();
	const phases = collectPhases(trimmed);
	if (phases.length === 0 && trimmed.length <= 120) phases.push(trimmed.replace(/\s+/g, " "));
	return {
		phases,
		paths: collectPaths(trimmed),
		destructive: collectDestructive(trimmed),
		lineCount: trimmed.split("\n").length,
	};
}

function riskBadge(score: number): { label: string; className: string } {
	if (score >= 0.8) return { label: `高风险 ${score.toFixed(2)}`, className: "jev-risk-badge high" };
	if (score >= 0.5) return { label: `中风险 ${score.toFixed(2)}`, className: "jev-risk-badge medium" };
	return { label: `低风险 ${score.toFixed(2)}`, className: "jev-risk-badge low" };
}

function commandArguments(value: unknown): string | null {
	if (value === null || typeof value !== "object") return null;
	const command = (value as { command?: unknown }).command;
	return typeof command === "string" && command.trim() ? command : null;
}

function formatArguments(value: unknown): string {
	try { return JSON.stringify(value ?? {}, null, 2) ?? "{}"; }
	catch { return String(value); }
}

export function JevConfirmationCard({ request, busy, now, onRespond }: {
	request: JevConfirmationRequest;
	busy: boolean;
	now: number;
	onRespond(approved: boolean, remember?: boolean): void;
}) {
	const args = formatArguments(request.arguments);
	const command = commandArguments(request.arguments);
	const insight = command ? analyzeCommand(command) : null;
	const fileChange = fileChangeBrief(request.arguments);
	const badge = riskBadge(request.riskScore);
	const expired = request.expiresAt <= now;
	return <section className="jev-confirmation-card" role="alertdialog" aria-modal="false" aria-labelledby={`jev-title-${request.requestId}`}>
		<div className="jev-confirmation-heading">
			<strong id={`jev-title-${request.requestId}`}>Jev 安全确认</strong>
			<span className={badge.className}>{badge.label}</span>
			<span>剩余 {formatRemaining(request.expiresAt - now)}</span>
		</div>
		<p>{request.prompt}</p>
		{fileChange && <div className="jev-confirmation-insight">
			<span className="jev-confirmation-label">文件变更</span>
			<div className="jev-confirmation-paths">
				<code>{fileChange.path}</code>
				<span>{fileChange.existed === false ? "新建文件" : fileChange.operation === "edit_file" ? "编辑文件" : "覆盖写入"}</span>
				{typeof fileChange.additions === "number" && <span>+{fileChange.additions}</span>}
				{typeof fileChange.deletions === "number" && <span>-{fileChange.deletions}</span>}
			</div>
			{fileChange.diffPreview && <pre className="jev-confirmation-diff">{fileChange.diffPreview}</pre>}
		</div>}
		{insight && insight.phases.length > 0 && <div className="jev-confirmation-insight">
			<span className="jev-confirmation-label">意图</span>
			<ol>{insight.phases.map((phase, index) => <li key={`phase-${index}`}>{phase}</li>)}</ol>
		</div>}
		{insight && insight.paths.length > 0 && <div className="jev-confirmation-insight">
			<span className="jev-confirmation-label">影响范围</span>
			<div className="jev-confirmation-paths">{insight.paths.map((path, index) => <code key={`path-${index}`}>{path}</code>)}</div>
		</div>}
		{insight && insight.destructive.length > 0 && <div className="jev-confirmation-destructive">
			<span className="jev-confirmation-label">破坏性操作</span>
			<ul>{insight.destructive.map((snippet, index) => <li key={`destructive-${index}`}><code>{snippet}</code></li>)}</ul>
		</div>}
		<p><strong>工具：</strong>{request.toolName} · <strong>风险：</strong>{request.riskScore.toFixed(2)}</p>
		{request.reasons.length > 0 && <ul>{request.reasons.map((reason, index) => <li key={`${request.requestId}-${index}`}>{reason}</li>)}</ul>}
		<details>
			<summary>{insight ? `查看完整命令（${insight.lineCount} 行）` : "查看本次操作参数"}</summary>
			<pre>{command ?? (args.length > 4000 ? `${args.slice(0, 4000)}\n…（已截断）` : args)}</pre>
		</details>
		<p>{request.allowRemember === false ? "此操作涉及磁盘、系统或项目外数据，需要本次明确确认。" : "长期允许仅保存 24 小时：shell 按具体命令、文件写入按目录生效，重启后仍有效。"}</p>
		<div className="jev-confirmation-actions">
			<button type="button" disabled={busy} onClick={() => onRespond(false)}>拒绝</button>
			<button type="button" className="primary" disabled={busy || expired} onClick={() => onRespond(true)}>允许这一次</button>
			{request.allowRemember !== false && <button type="button" disabled={busy || expired} onClick={() => onRespond(true, true)}>以后允许此操作</button>}
		</div>
	</section>;
}
