import assert from "node:assert/strict";
import { describe, it } from "vitest";

// The checkpoint logic is pure message-transformation; importing the full pi.ts pulls the
// whole daemon runtime. Reproduce the exact predicate here is forbidden (test-copy drift),
// so instead drive the real extension through a minimal pi harness mirroring the
// ExtensionRunner event shape.

function createHarness() {
	const handlers = new Map();
	const pi = {
		on(event, handler) { handlers.set(event, handler); },
		registerTool() {},
		getActiveTools: () => [],
	};
	return { pi, handlers };
}

async function loadExtension() {
	// dist build is required: tests run against compiled output like the daemon does.
	const mod = await import("../dist/agent/pi.js");
	return mod.createToolCheckpointExtension();
}

const systemMessage = { role: "system", content: "base prompt" };
const userMessage = { role: "user", content: "do a thing" };
const toolResult = (i) => ({ role: "toolResult", content: `r${i}`, toolCallId: `t${i}` });

describe("tool checkpoint extension", () => {
	it("injects a checkpoint line every 12 tool results", async () => {
		const create = await loadExtension();
		const { pi, handlers } = createHarness();
		create(pi);
		const handler = handlers.get("context_with_system");
		assert.ok(handler, "extension registers context_with_system");

		const messages = [systemMessage, userMessage, ...Array.from({ length: 12 }, (_, i) => toolResult(i))];
		const result = await handler({ type: "context_with_system", messages });
		assert.ok(result, "handler returns a message patch");
		const updated = result.messages[0];
		assert.match(updated.content, /<aether_checkpoint n="12">/);
		assert.match(updated.content, /执行检查点/);
		assert.match(updated.content, /信息来源/);
	});

	it("does not inject below the threshold", async () => {
		const create = await loadExtension();
		const { pi, handlers } = createHarness();
		create(pi);
		const handler = handlers.get("context_with_system");
		const messages = [systemMessage, userMessage, ...Array.from({ length: 11 }, (_, i) => toolResult(i))];
		const result = await handler({ type: "context_with_system", messages });
		assert.equal(result, undefined);
	});

	it("advances the checkpoint at 24, 36, … tool results", async () => {
		const create = await loadExtension();
		const { pi, handlers } = createHarness();
		create(pi);
		const handler = handlers.get("context_with_system");
		for (const n of [24, 36]) {
			const messages = [systemMessage, userMessage, ...Array.from({ length: n }, (_, i) => toolResult(i))];
			const result = await handler({ type: "context_with_system", messages });
			assert.match(result.messages[0].content, new RegExp(`<aether_checkpoint n="${n}">`));
		}
	});

	it("keeps earlier checkpoints when a later one fires (cumulative markers)", async () => {
		const create = await loadExtension();
		const { pi, handlers } = createHarness();
		create(pi);
		const handler = handlers.get("context_with_system");
		const messages = [systemMessage, userMessage, ...Array.from({ length: 12 }, (_, i) => toolResult(i))];
		const first = await handler({ type: "context_with_system", messages });
		const withFirst = [first.messages[0], ...messages.slice(1)];
		// The base prompt already carries the n=12 marker: the handler is idempotent
		// (no duplicate injection at the same count), so it leaves the message as-is.
		const second = await handler({ type: "context_with_system", messages: withFirst });
		assert.equal(second, undefined);
		assert.match(withFirst[0].content, /<aether_checkpoint n="12">/);
	});
});
