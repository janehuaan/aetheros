/** Turn verbose upstream errors into a short, actionable message for chat UI. */
export function formatAgentError(error: string): string {
	// A mandate only dies with the daemon (restart/recovery) or after the turn
	// settled; neither is a model failure. Say so instead of flashing a red error.
	if (/Execution mandate (was revoked|closed|revoked because)/i.test(error)) {
		return "本轮因内核重启或回合结束而中断，进度已保留。稍后重新发送即可继续；这不是模型执行失败。";
	}
	const tokenLimit = /Pi run exceeded the (\d+)-token budget/.exec(error);
	if (tokenLimit) return `本轮累计 Token 用量超过设置的 ${Number(tokenLimit[1]).toLocaleString("zh-CN")} 上限，执行已停止。`;
	if (/auth_unavailable|no auth available/i.test(error)) {
		return "中转服务当前没有可用的上游凭证（auth_unavailable）。这不代表自建网关的总额度耗尽；请检查该模型路由的账号池、凭证冷却/轮询状态，稍后重试。";
	}
	if (/RESOURCE_EXHAUSTED|insufficient_quota|quota exceeded|quota.*exhaust|resource has been exhausted/i.test(error)) {
		return "上游返回 RESOURCE_EXHAUSTED，表示这次请求被上游按额度或速率限制拒绝；仅凭此错误不能判断自建网关的总额度已耗尽。请检查具体模型路由和上游凭证池状态，稍后重试。";
	}
	if (/\b404\b|NOT_FOUND|requested entity was not found/i.test(error)) {
		return "所选网关找不到这个模型（HTTP 404 / NOT_FOUND）。请检查模型 ID 是否受该中转服务支持，以及它映射的上游模型是否仍可用。";
	}
	if (/\b429\b|rate.?limit|too many requests/i.test(error)) {
		const retryAfter = /retry[- ]after["']?\s*[:=]\s*["']?([^,"'}\s]+)/i.exec(error)?.[1];
		return `模型服务当前限流（HTTP 429），本轮已停止。请稍后再试${retryAfter ? `（建议等待 ${retryAfter}）` : ""}，或检查所选服务商及其上游模型账号的速率/配额限制。`;
	}
	if (/\b503\b|temporarily unavailable|service unavailable/i.test(error)) {
		return "模型服务暂时不可用（HTTP 503），本轮已停止。稍后可以重试，或检查模型服务状态。";
	}
	if (/ENTITLEMENT_ERROR/i.test(error) && /\b403\b/.test(error)) {
		return "模型服务拒绝了本轮请求（403：当前账号没有该模型的使用权限）。请在模型设置中切换到账号可用的模型，或检查网关所用的服务账号。";
	}
	return error;
}
