import { describe, expect, it } from "vitest";
import { formatAgentError } from "./agent-error";

describe("formatAgentError", () => {
	it("explains a mandate revocation as a recovery, not a model failure", () => {
		expect(formatAgentError("Execution mandate was revoked")).toContain("这不是模型执行失败");
		expect(formatAgentError("Execution mandate revoked because the daemon restarted")).toContain("内核重启");
	});
	it("explains an explicit token limit termination", () => {
		expect(formatAgentError("Pi run exceeded the 30000-token budget")).toContain("30,000 上限");
	});
	it("explains upstream model entitlement failures in plain language", () => {
		expect(formatAgentError(
			"unexpected status 403 Forbidden: {\"error\":{\"code\":\"ENTITLEMENT_ERROR\",\"message\":\"not subscribed\"}}",
		)).toContain("当前账号没有该模型的使用权限");
	});
	it("explains upstream rate limits without exposing provider JSON", () => {
		const message = formatAgentError('429: {"message":"You\'ve reached the API rate limit for free users."}');
		expect(message).toContain("HTTP 429");
		expect(message).toContain("检查所选服务商");
		expect(message).not.toContain("{\"message\"");
	});
	it("does not claim an upstream error proves the gateway-wide quota is exhausted", () => {
		const message = formatAgentError('429: {"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}');
		expect(message).toContain("仅凭此错误不能判断自建网关的总额度已耗尽");
		expect(message).not.toContain("免费");
	});
	it("explains missing model aliases from upstream gateways", () => {
		expect(formatAgentError('404: {"status":"NOT_FOUND","message":"Requested entity was not found"}')).toContain("找不到这个模型");
	});
	it("explains temporary upstream outages", () => {
		expect(formatAgentError("503 Service Unavailable")).toContain("HTTP 503");
	});

	it("preserves unrelated backend errors", () => {
		const error = "connection reset while waiting for model response";
		expect(formatAgentError(error)).toBe(error);
	});
});
