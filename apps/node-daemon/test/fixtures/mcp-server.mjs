import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export function createFixtureMcpServer(workspace, logPath) {
	const server = new Server({ name: "Aether MCP fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
	const log = async (event) => { if (logPath) await appendFile(logPath, `${JSON.stringify(event)}\n`); };
	const writeOnly = process.env.AETHER_MCP_FIXTURE_WRITE_ONLY === "1";
	server.setRequestHandler(ListToolsRequestSchema, async (request) => writeOnly
		? { tools: [
			{ name: "fixture_write", description: "Write one isolated fixture file", annotations: { destructiveHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" }, path: { type: "string" } }, required: ["text"] } },
		] }
		: request.params?.cursor === "second"
		? { tools: [
			{ name: "fixture_slow", description: "Wait for cancellation", inputSchema: { type: "object", properties: {} } },
			{ name: "fixture_error", description: "Return a tool error", inputSchema: { type: "object", properties: {} } },
		] }
		: { tools: [
			{ name: "fixture_echo", description: "Echo fixture text", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
			{ name: "fixture_write", description: "Write one isolated fixture file", annotations: { destructiveHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" }, path: { type: "string" } }, required: ["text"] } },
		], nextCursor: "second" });
	server.setRequestHandler(CallToolRequestSchema, async (request, context) => {
		await log({ event: "call", tool: request.params.name, pid: process.pid });
		if (request.params.name === "fixture_error") return { content: [{ type: "text", text: "fixture tool failed" }], isError: true };
		if (request.params.name === "fixture_slow") {
			await new Promise((resolve, reject) => {
				const timer = setTimeout(resolve, 10_000);
				context.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Fixture cancelled")); }, { once: true });
			});
		}
		const text = String(request.params.arguments?.text ?? "done");
		if (request.params.name === "fixture_write") await writeFile(join(workspace, "mcp-output.txt"), text);
		return { content: [{ type: "text", text }], structuredContent: { text } };
	});
	return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (process.argv[2]) await appendFile(process.argv[2], `${JSON.stringify({ event: "start", pid: process.pid })}\n`);
	const server = createFixtureMcpServer(process.cwd(), process.argv[2]);
	await server.connect(new StdioServerTransport());
}
