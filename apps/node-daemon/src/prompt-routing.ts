/**
 * Prompt tiering used to decide whether a turn may use the configured cheap model.
 *
 * The cheap model is only a latency win on pure conversation (measured through the Magpie
 * gateway, a one-line prompt answered in 0.9-1.0s versus 0.7-0.8s on the session model), so
 * every request that asks the agent to *do* something must keep the session model.
 */
export type PromptRoute = {
	mode: "chat" | "code";
	recommended_tier: "fast" | "thinking" | "max";
	confidence: number;
	requires_workspace: boolean;
	reason: string;
};

/** Server-side pre-turn routing used by the daemon for scheduling and model selection. */
export function routePrompt(prompt: string, hasWorkspace: boolean): PromptRoute {
	const text = prompt.trim();
	const decision = (mode: PromptRoute["mode"], tier: PromptRoute["recommended_tier"], confidence: number, requiresWorkspace: boolean, reason: string): PromptRoute => ({ mode, recommended_tier: tier, confidence, requires_workspace: requiresWorkspace, reason });
	if (!text) return decision("chat", "fast", 0.95, false, "Empty prompt defaults to lightweight chat");
	if (/(全栈重构|全面重构|架构重构|迁移到|模块重写|性能优化专项|深度分析整个项目)|\b(refactor the entire|rewrite architecture|migrate from .* to|deep architecture review)\b/i.test(text)) {
		return decision("code", "max", 0.96, true, "Detected heavy architectural refactoring intent");
	}
	const conversationalPatterns = [/^(你好|您好|hi|hello|hey|在吗|在不在)[\s!！?？~.]*$/i, /^(谢谢|多谢|thanks|thank you|ok|好的|收到|了解|明白)[\s!！?？~.]*$/i, /(解释一下|是什么|为什么|怎么理解|区别是什么|对比|聊聊|讲个笑话|写首诗|翻译一下|介绍一下)/i, /\b(explain|what is|why is|difference between|compare|tell me about|translate)\b/i];
	const actionPatterns = [/(重构|写一个|实现|改bug|修复|编写|报错|代码|函数|组件|接口|单测|构建|编译|依赖|安装|部署|提交|分支)/i, /(日志|异常|错误堆栈|崩溃|卡住|变慢|变卡|定位问题|排查)/i, /(跑不起来|跑一下|跑试试|试试看|运行一下|跑下|跑通|启不来|打不开)/i, /(加个|做个|弄个|搞个|补个).*(弹窗|按钮|页面|功能|接口|样式|组件|卡片|列表|表单|路由|输入框)/i, /\.(ts|tsx|js|jsx|py|go|c|cpp|h|java|swift|json|ya?ml|html|css|vue|svelte)\b/i, /```[a-z0-9_-]*\n[\s\S]*?\n```/i, /(帮我|给我|请你|麻烦).{0,8}(改|修|写|删|加|做|跑|执行|安装|部署|提交|推送|重启|更新|重命名|移动|复制|创建|生成|检查|排查|调试|优化|清理|读取|查看|列出|查找|搜索)/i, /^(改|修|写|删|加|做|跑|执行|安装|部署|提交|推送|重启|更新|重命名|移动|复制|创建|生成|检查|排查|调试|优化|清理|读取|查看|列出|查找|搜索|看看|看下|查|读|列|找|搜)/i];
	const isConversational = conversationalPatterns.some((pattern) => pattern.test(text)) && !actionPatterns.some((pattern) => pattern.test(text));
	if (isConversational && text.length <= 120) return decision("chat", "fast", 0.95, false, "Matched short conversational inquiry or explanation");
	const matches = actionPatterns.filter((pattern) => pattern.test(text)).length;
	if (matches) return decision("code", "thinking", Math.min(0.98, 0.8 + matches * 0.05), true, `Detected technical or action keywords (score=${matches})`);
	if (hasWorkspace && text.length > 10) return decision("code", "thinking", 0.7, true, "Workspace request keeps the session model");
	return decision("chat", "thinking", 0.6, false, "Unclassified request keeps the session model");
}
