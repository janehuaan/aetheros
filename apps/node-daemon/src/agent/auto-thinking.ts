export type AutomaticThinkingLevel = "low" | "medium" | "high";

const CODE_BLOCK = /```/;
const STACK_TRACE = /\b(?:at\s+\S+\s+\(|traceback|stack trace|exception in thread)\b/i;
const ERROR_WORDS = /\b(?:error|exception|failed|failure|crash|panic)\b|错误|异常|失败|崩溃/i;
const HARD_WORDS = /\b(?:debug|root cause|refactor|architect|design|audit|prove|analy[sz]e|migrat|optimi[sz]e|race|deadlock|security|vulnerab|concurren|why)\b|调试|根因|重构|架构|设计|审计|证明|分析|迁移|优化|竞态|死锁|安全|漏洞|并发|为什么/i;
const MULTI_STEP = /\b(?:step by step|compare|across|multiple files?|first.*then)\b|分别|对比|多个|逐步|先.*再/i;
const CODING_WORDS = /\b(?:function|implement|code|api|endpoint|test|typescript|javascript|python|sql|bug)\b|函数|代码|实现|接口|测试|报错|脚本/i;

/**
 * Pick a thinking level from the shape of the request.
 *
 * A simple chat turn does not need to reason before answering, while code, stack
 * traces and multi-step analysis do. The score deliberately defaults to
 * `medium`: only a clearly trivial prompt drops to `low`, and only two or more
 * independent hard signals raise it to `high`.
 */
export function resolveAutomaticThinkingLevel(input: {
	prompt: string;
	imageCount?: number;
	historyMessages?: number;
}): AutomaticThinkingLevel {
	const prompt = input.prompt.trim();
	if (!prompt) return "low";
	const chars = [...prompt].length;
	let score = 0;
	if (CODE_BLOCK.test(prompt) || STACK_TRACE.test(prompt)) score += 2;
	if (ERROR_WORDS.test(prompt)) score += 1;
	if (HARD_WORDS.test(prompt)) score += 1;
	if (CODING_WORDS.test(prompt)) score += 1;
	if (MULTI_STEP.test(prompt)) score += 1;
	if (chars > 1_200) score += 2;
	else if (chars > 400) score += 1;
	if ((input.imageCount ?? 0) > 0) score += 1;
	if ((input.historyMessages ?? 0) > 40) score += 1;
	if (score >= 2) return "high";
	if (score === 0 && chars <= 240) return "low";
	return "medium";
}
