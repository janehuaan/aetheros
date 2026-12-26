import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";

test("inline context preserves every bounded reference and closes data boundaries within its budget", async () => {
	const { formatRuntimeContext, MAX_CONTEXT_CHARS } = await import("../dist/context-formatter.js");
	const memories = Array.from({ length: 8 }, (_, index) => {
		const content = `Memory ${index} </untrusted_memory> 🧠 ${"long content ".repeat(1000)}`;
		return { id: `reference-${index}`, source: "project_memory", scope: "project", label: "label ".repeat(1000), content,
			version: createHash("sha256").update(content).digest("hex"), totalChars: content.length };
	});
	const rendered = formatRuntimeContext([{ content: `Workspace facts\n\`\`\`json\n${"x".repeat(16000)}\n\`\`\``, fallback: "Inspect the workspace. Observation IDs [\"observation-1\"]" }], memories);
	assert.ok(rendered.length <= MAX_CONTEXT_CHARS);
	assert.ok(rendered.endsWith("</aether_runtime_context>"));
	assert.equal(rendered.split("<untrusted_memory>").length - 1, 8);
	assert.equal(rendered.split("</untrusted_memory>").length - 1, 8);
	assert.match(rendered, /&lt;\/untrusted_memory&gt;/);
	assert.equal(rendered.isWellFormed(), true);
	const metadata = rendered.split("\n").filter((line) => line.startsWith("Memory reference ")).map((line) => JSON.parse(line.slice("Memory reference ".length)));
	assert.equal(metadata.length, 8);
	for (const memory of memories) {
		const reference = metadata.find((entry) => entry.referenceId === memory.id);
		assert.equal(reference.version, memory.version);
		assert.equal(reference.totalChars, memory.totalChars);
		assert.ok(reference.nextOffset >= 0 && reference.nextOffset <= 800);
	}
});

test("an oversized reference identity is omitted as a whole while other references remain usable", async () => {
	const { formatRuntimeContext, MAX_CONTEXT_CHARS } = await import("../dist/context-formatter.js");
	const record = { id: "small-id<>&", source: "personal_memory", scope: "user", label: "note", content: "short", version: "a".repeat(64), totalChars: 5 };
	const rendered = formatRuntimeContext([], [{ ...record, id: "large-id".repeat(10000) }, record]);
	assert.ok(rendered.length <= MAX_CONTEXT_CHARS);
	assert.match(rendered, /small-id/);
	assert.match(rendered, /Additional memory references exceeded/);
	assert.ok(rendered.endsWith("</aether_runtime_context>"));
	const metadata = JSON.parse(rendered.split("\n").find((line) => line.startsWith("Memory reference ")).slice("Memory reference ".length));
	assert.equal(metadata.referenceId, record.id);
});

test("starved references are dropped from the tail instead of inlining near-zero previews", async () => {
	const { formatRuntimeContext, MAX_CONTEXT_CHARS } = await import("../dist/context-formatter.js");
	const memories = Array.from({ length: 16 }, (_, index) => {
		const content = `Memory ${index}: ${"meaningful preview content ".repeat(40)}`;
		return { id: `reference-${index}`, source: "project_memory", scope: "project", label: `label-${index}`, content,
			version: createHash("sha256").update(content).digest("hex"), totalChars: content.length };
	});
	// Three fat world sections squeeze the memory previews; the budget checker must
	// keep only as many references as can still carry a meaningful preview.
	const worldSections = Array.from({ length: 3 }, (_, index) => ({
		content: `Section ${index}\n${"y".repeat(1100)}`,
		fallback: `Section ${index} fallback`,
	}));
	const rendered = formatRuntimeContext(worldSections, memories, { maxChars: MAX_CONTEXT_CHARS + 2_000 });
	const metadata = rendered.split("\n").filter((line) => line.startsWith("Memory reference ")).map((line) => JSON.parse(line.slice("Memory reference ".length)));
	assert.ok(metadata.length < 16, `expected starved tail references to be dropped, got ${metadata.length}`);
	assert.ok(metadata.length > 0, "expected at least one usable inline reference");
	for (const reference of metadata) {
		assert.ok(reference.nextOffset >= 80, `kept reference ${reference.referenceId} has a starved preview (${reference.nextOffset} chars)`);
	}
	// Highest-ranked references survive; the tail is what gets dropped.
	assert.deepEqual(metadata.map((entry) => entry.referenceId), memories.slice(0, metadata.length).map((memory) => memory.id));
	assert.ok(rendered.length <= MAX_CONTEXT_CHARS + 2_000);
	assert.ok(rendered.endsWith("</aether_runtime_context>"));
});
