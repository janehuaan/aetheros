import { readFile } from "node:fs/promises";
import { getUserProfile } from "./conversation-config.js";
import { readMemoryHandbook } from "./memory-ops.js";
import { instancesPath } from "./paths.js";
import { listPersonalMemories } from "./storage.js";
import { DatabaseSync } from "node:sqlite";
import { databasePath } from "./paths.js";

/**
 * Topics we can recognise in the user's own memory, profile, and active projects.
 *
 * The list is deliberately technology-shaped: it has to turn free-form session digests and
 * preference notes into a small set of explainable labels that can rank news items. A label
 * that never appears in memory is simply not returned, so the feed stays neutral for a new
 * install.
 */
const TOPICS: Array<{ id: string; label: string; aliases: string[] }> = [
	{ id: "agent", label: "Agent / MCP", aliases: ["agent", "agentic", "mcp", "tool use", "tool calling", "multi-agent"] },
	{ id: "coding-agent", label: "Coding Agent", aliases: ["claude code", "codex", "cursor", "windsurf", "aider", "opencode", "cline", "coding agent"] },
	{ id: "model-release", label: "模型发布", aliases: ["openai", "anthropic", "claude", "gemini", "deepseek", "qwen", "glm", "mistral", "gpt", "llama"] },
	{ id: "local-llm", label: "本地模型", aliases: ["llama.cpp", "gguf", "ollama", "vllm", "quantization", "本地模型", "offline model"] },
	{ id: "memory", label: "记忆 / RAG", aliases: ["memory", "embedding", "rag", "vector", "recall", "记忆"] },
	{ id: "inference", label: "推理与部署", aliases: ["inference", "serving", "gpu", "cuda", "mlx", "tensorrt", "推理"] },
	{ id: "macos", label: "macOS / Swift", aliases: ["macos", "swift", "swiftui", "appkit", "webkit", "xcode"] },
	{ id: "ios", label: "iOS / 移动端", aliases: ["ios", "iphone", "safari", "mobile app", "mobile端"] },
	{ id: "browser-automation", label: "浏览器自动化", aliases: ["playwright", "cdp", "browser automation", "ego lite", "浏览器", "chrome devtools"] },
	{ id: "rust", label: "Rust", aliases: ["rust", "cargo", "tokio"] },
	{ id: "typescript", label: "TypeScript / Web", aliases: ["typescript", "react", "electron", "node.js", "vite", "next.js"] },
	{ id: "python", label: "Python", aliases: ["python", "pandas", "pypi", "uv ", "jupyter"] },
	{ id: "pcb-eda", label: "PCB / EDA", aliases: ["pcb", "eda", "嘉立创", "jlcpcb", "kicad", "立创", "easyeda"] },
	{ id: "reverse-engineering", label: "逆向工程", aliases: ["reverse engineering", "decompile", "obfuscation", "binary", "逆向"] },
	{ id: "swarm", label: "多智能体编排", aliases: ["swarm", "orchestration", "crewai", "langgraph", "autogen", "编排"] },
	{ id: "data-analysis", label: "数据分析", aliases: ["data analysis", "backtest", "statistics", "pandas", "数据分析", "回测"] },
	{ id: "local-first", label: "Local-first / 隐私", aliases: ["local-first", "self-hosted", "privacy", "私有化", "本地优先"] },
];

/** Broad topics are common in any AI note, so they must not drown out specific ones. */
const TOPIC_BASE: Record<string, number> = {
	agent: 1.2,
	"coding-agent": 1.1,
	"model-release": 0.35,
	"local-llm": 0.9,
	memory: 0.9,
	inference: 0.7,
	macos: 1.0,
	ios: 0.8,
	"browser-automation": 1.0,
	rust: 0.7,
	typescript: 0.8,
	python: 0.5,
	"pcb-eda": 1.0,
	"reverse-engineering": 0.9,
	swarm: 0.9,
	"data-analysis": 0.6,
	"local-first": 0.8,
};

const CATEGORY_WEIGHT: Record<string, number> = {
	project: 3,
	preference: 3,
	decision: 2,
	experience: 1.2,
	temporary: 0.5,
};

export interface IntelInterest {
	id: string;
	label: string;
	weight: number;
	aliases: string[];
}

export interface IntelInterestProfile {
	interests: IntelInterest[];
}

function collectMatches(text: string, aliases: string[]): number {
	const haystack = text.toLowerCase();
	let count = 0;
	for (const alias of aliases) {
		const needle = alias.toLowerCase();
		if (!needle) continue;
		let index = haystack.indexOf(needle);
		while (index >= 0 && count < 4) {
			count += 1;
			index = haystack.indexOf(needle, index + needle.length);
		}
	}
	return count;
}

/** Replies in the Today intel stream are the user's latest steering signal. */
function readIntelFeedback(): string {
	try {
		const db = new DatabaseSync(databasePath, { readOnly: true });
		try {
			const row = db.prepare("SELECT value FROM key_values WHERE key=?").get("intel:stream") as { value?: string } | undefined;
			const parsed = row?.value ? JSON.parse(row.value) as { messages?: unknown } : {};
			const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
			return messages
				.filter((message): message is { role: string; content: string } => Boolean(
					message && typeof message === "object"
					&& (message as { role?: unknown }).role === "user"
					&& typeof (message as { content?: unknown }).content === "string",
				))
				.slice(-20)
				.map((message) => message.content)
				.join("\n");
		} finally {
			db.close();
		}
	} catch {
		return "";
	}
}

async function readProjectNames(): Promise<string> {
	try {
		const raw = await readFile(instancesPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return "";
		return parsed
			.flatMap((entry) => {
				if (!entry || typeof entry !== "object") return [];
				const cwd = (entry as { cwd?: unknown }).cwd;
				const label = (entry as { label?: unknown }).label;
				return [typeof cwd === "string" ? cwd : "", typeof label === "string" ? label : ""];
			})
			.filter(Boolean)
			.join("\n");
	} catch {
		return "";
	}
}

/** Pure scoring pass used by the profile builder and by tests. */
export function deriveIntelInterests(sources: Array<{ text: string; multiplier: number }>): IntelInterest[] {
	const score = new Map<string, number>();
	for (const { text, multiplier } of sources) {
		if (!text) continue;
		for (const topic of TOPICS) {
			const hits = collectMatches(text, topic.aliases);
			if (!hits) continue;
			const base = TOPIC_BASE[topic.id] ?? 0.8;
			// Repeated mentions saturate: the fifth "agent" in a note is not five times
			// more important than the first, and raw multiplication let broad words win.
			score.set(topic.id, (score.get(topic.id) ?? 0) + Math.log2(1 + hits) * multiplier * base);
		}
	}
	const max = Math.max(0, ...score.values());
	if (max <= 0) return [];
	return TOPICS
		.map((topic) => ({
			id: topic.id,
			label: topic.label,
			weight: Math.round(((score.get(topic.id) ?? 0) / max) * 100) / 10,
			aliases: topic.aliases,
		}))
		.filter((topic) => topic.weight > 0)
		.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label))
		.slice(0, 10);
}

/**
 * Aggregate the user's own text into weighted interests. No model call and no network: this
 * runs on every feed refresh and has to stay cheap and deterministic.
 */
export async function buildIntelInterestProfile(): Promise<IntelInterestProfile> {
	const readMemories = async (): Promise<{ memories: Record<string, unknown>[] }> => {
		try {
			return { memories: listPersonalMemories({ limit: 80 }).memories };
		} catch {
			return { memories: [] };
		}
	};
	const [profile, memories, handbook, projects, pushFeedback] = await Promise.all([
		getUserProfile().catch(() => ({})),
		readMemories(),
		Promise.resolve(readMemoryHandbook()).catch(() => ""),
		readProjectNames(),
		Promise.resolve(readIntelFeedback()),
	]);

	const profileText = Object.entries(profile)
		.filter(([key]) => !["avatar", "avatarUrl", "avatarEmoji", "updatedAt", "synced"].includes(key))
		.map(([, value]) => typeof value === "string" ? value : "")
		.join("\n");
	const sources: Array<{ text: string; multiplier: number }> = [{ text: profileText, multiplier: 1.5 }];
	for (const memory of memories.memories) {
		const category = typeof memory.category === "string" ? memory.category : "experience";
		const content = typeof memory.content === "string" ? memory.content : "";
		const importance = typeof memory.importance === "number" ? memory.importance : 0.6;
		const updatedAt = typeof memory.updatedAt === "string" ? Date.parse(memory.updatedAt) : NaN;
		const ageDays = Number.isFinite(updatedAt) ? Math.max(0, (Date.now() - updatedAt) / 86_400_000) : 90;
		// A six-month-old project note should still count, but not as much as one from last week.
		const recency = 0.5 + 0.5 * Math.exp(-ageDays / 90);
		sources.push({
			text: content,
			multiplier: (CATEGORY_WEIGHT[category] ?? 1) * (0.6 + importance * 0.8) * recency,
		});
	}
	sources.push({ text: handbook, multiplier: 0.6 }, { text: projects, multiplier: 1.2 });
	// The user can simply reply in the Today stream ("多推 Rust", "少推模型发布"). Split
	// clauses so a negative request subtracts that topic instead of accidentally boosting it.
	for (const clause of pushFeedback.split(/[。！？；\n，,]/).map((part) => part.trim()).filter(Boolean)) {
		const negative = /少推|不要|不感兴趣|别推|减少|取消/.test(clause);
		sources.push({ text: clause, multiplier: negative ? -2.5 : 2.5 });
	}
	return { interests: deriveIntelInterests(sources) };
}

/** Score one feed item against the interest profile; reasons are labels for the UI. */
export function scoreIntelItem(item: { title: string; summary?: string; company?: string; source?: string }, profile: IntelInterestProfile): { relevance: number; reasons: string[] } {
	if (!profile.interests.length) return { relevance: 0, reasons: [] };
	const haystack = `${item.title} ${item.summary ?? ""} ${item.company ?? ""} ${item.source ?? ""}`.toLowerCase();
	let relevance = 0;
	const reasons: string[] = [];
	for (const interest of profile.interests) {
		if (!interest.aliases.some((alias) => alias && haystack.includes(alias.toLowerCase()))) continue;
		relevance += interest.weight;
		reasons.push(interest.label);
	}
	return { relevance, reasons };
}
