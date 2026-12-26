import { createHmac, timingSafeEqual } from "node:crypto";

export type PiWorkerToolDescriptor = {
	name: string;
	label?: string;
	description: string;
	promptSnippet?: string;
	exposure?: "direct" | "deferred" | "codemode" | "model-only";
	namespace?: { name: string; description?: string; instructions?: string };
	parameters: Record<string, unknown>;
};

/** JSONL messages used to keep the official Pi loop in a killable worker process. */
export type PiWorkerMessage =
	| { id: string; type: "start"; secret: string; options: Record<string, unknown>; tools: PiWorkerToolDescriptor[]; keepWarm?: boolean }
	| { id: string; type: "next_turn"; options: Record<string, unknown>; tools: PiWorkerToolDescriptor[] }
	| { id: string; type: "dispose" }
	| { id: string; type: "cancel" }
	| { id: string; type: "tool_result"; requestId: string; result?: unknown; error?: string }
	| { id: string; type: "tool_update"; requestId: string; update: unknown }
	| { id: string; type: "approval_result"; requestId: string; approved: boolean }
	| { id: string; type: "ui_result"; requestId: string; value?: unknown }
	| { id: string; type: "checkpoint_result"; requestId: string; error?: string }
	| { id: string; type: "session_control"; action: "set_model" | "set_thinking_level"; value: string }
	| { id: string; type: "session_control"; action: "steer" | "follow_up"; prompt: string; images?: unknown[] }
	| { id: string; type: "session_control"; action: "get_follow_up_count" }
	| { id: string; type: "session_control_result"; requestId: string; disposition?: string; pendingFollowUps?: number; error?: string }
	| { id: string; type: "mandate"; mandateId: string }
	| { id: string; type: "ready"; pid: number }
	| { id: string; type: "tool_call"; requestId: string; toolName: string; toolCallId: string; params: unknown }
	| { id: string; type: "approval_request"; requestId: string; request: Record<string, unknown> }
	| { id: string; type: "ui_request"; requestId: string; event: unknown }
	| { id: string; type: "event"; event: unknown }
	| { id: string; type: "idle_event"; event: unknown }
	| { id: string; type: "checkpoint"; message: unknown }
	| { id: string; type: "usage"; usage: unknown }
	| { id: string; type: "mcp_state"; scope: string; digest: string; connectionId: string; state: { name: string; status: string; toolCount: number; toolNames: string[]; error?: string } }
	| { id: string; type: "completed"; result: unknown }
	| { id: string; type: "turn_completed"; result: unknown; historyLength: number; sessionReusable?: boolean }
	| { id: string; type: "failed"; error: string };

export type SignedPiWorkerMessage = PiWorkerMessage & { mac: string };

export function signPiWorkerMessage(secret: string, message: PiWorkerMessage): SignedPiWorkerMessage {
	return { ...message, mac: createHmac("sha256", secret).update(JSON.stringify(message)).digest("hex") };
}

export function verifyPiWorkerMessage(secret: string, value: unknown): PiWorkerMessage | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.id !== "string" || candidate.id.length < 1 || candidate.id.length > 128 || typeof candidate.type !== "string" || typeof candidate.mac !== "string") return null;
	const { mac, ...unsigned } = candidate;
	const expected = Buffer.from(createHmac("sha256", secret).update(JSON.stringify(unsigned)).digest("hex"), "hex");
	let received: Buffer;
	try { received = Buffer.from(mac, "hex"); } catch { return null; }
	if (received.length !== expected.length || !timingSafeEqual(expected, received)) return null;
	if (!isPiWorkerMessage(unsigned)) return null;
	return unsigned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isToolDescriptorList(tools: unknown): boolean {
	return Array.isArray(tools) && tools.every((tool) => isRecord(tool) && typeof tool.name === "string" && typeof tool.description === "string" && isRecord(tool.parameters));
}

function isPiWorkerMessage(value: Record<string, unknown>): value is PiWorkerMessage {
	const id = typeof value.id === "string";
	switch (value.type) {
		case "start": return id && typeof value.secret === "string" && isRecord(value.options) && isToolDescriptorList(value.tools) && (value.keepWarm === undefined || typeof value.keepWarm === "boolean");
		case "next_turn": return id && isRecord(value.options) && isToolDescriptorList(value.tools);
		case "dispose": return id;
		case "cancel": return id;
		case "tool_result": return id && typeof value.requestId === "string" && ("result" in value || typeof value.error === "string");
		case "tool_update": return id && typeof value.requestId === "string" && "update" in value;
		case "approval_result": return id && typeof value.requestId === "string" && typeof value.approved === "boolean";
		case "ui_result": return id && typeof value.requestId === "string";
		case "checkpoint_result": return id && typeof value.requestId === "string";
		case "session_control": return id && (value.action === "get_follow_up_count" || (value.action === "set_model" || value.action === "set_thinking_level") && typeof value.value === "string" || (value.action === "steer" || value.action === "follow_up") && typeof value.prompt === "string" && (value.images === undefined || Array.isArray(value.images)));
		case "session_control_result": return id && typeof value.requestId === "string" && (value.disposition === undefined || typeof value.disposition === "string") && (value.pendingFollowUps === undefined || (Number.isSafeInteger(value.pendingFollowUps) && Number(value.pendingFollowUps) >= 0));
		case "mandate": return id && typeof value.mandateId === "string" && value.mandateId.length > 0;
		case "ready": return id && Number.isSafeInteger(value.pid) && Number(value.pid) > 0;
		case "tool_call": return id && typeof value.requestId === "string" && typeof value.toolName === "string" && typeof value.toolCallId === "string" && "params" in value;
		case "approval_request": return id && typeof value.requestId === "string" && isRecord(value.request);
		case "ui_request": return id && typeof value.requestId === "string" && "event" in value;
		case "event": return id && "event" in value;
		case "idle_event": return id && "event" in value;
		case "checkpoint": return id && "message" in value;
		case "usage": return id && "usage" in value;
		case "mcp_state": return id && typeof value.scope === "string" && typeof value.digest === "string" && typeof value.connectionId === "string" && isRecord(value.state) && typeof value.state.name === "string" && typeof value.state.status === "string" && Number.isSafeInteger(value.state.toolCount) && Array.isArray(value.state.toolNames);
		case "completed": return id && "result" in value;
		case "turn_completed": return id && "result" in value && Number.isSafeInteger(value.historyLength) && Number(value.historyLength) >= 0 && (value.sessionReusable === undefined || typeof value.sessionReusable === "boolean");
		case "failed": return id && typeof value.error === "string";
		default: return false;
	}
}
