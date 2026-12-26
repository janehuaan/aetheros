/** Shared wire contract for Electron-to-daemon JSON IPC. */
export type SessionMode = "chat" | "code";

/**
 * Version of the desktop↔daemon wire contract.
 *
 * The daemon ships as an independently updatable kernel, so a machine can hold a kernel newer or
 * older than the desktop app that spawns it. Bump this whenever a client request, server event, or
 * response shape changes. The desktop only adopts an installed kernel whose manifest declares this
 * exact version; everything else falls back to the copy bundled with the app.
 */
export const PROTOCOL_VERSION = 1;

export type SessionInfo = {
	sessionId: string;
	cwd: string;
	mode: SessionMode;
	name?: string;
	model?: string;
	thinkingLevel?: string;
	inMemory?: boolean;
	/** Internal ephemeral subagent session (e.g. swarm worker); hidden from user project/chat lists. */
	ephemeral?: boolean;
	running: boolean;
	dispatching: boolean;
	createdAt: string;
	updatedAt: string;
};

export type ClientRequest =
	| { type: "health"; id: string }
	| { type: "shutdown"; id: string; drain?: boolean }
	| { type: "list_sessions"; id: string }
	| { type: "create_session"; id: string; cwd: string; mode?: SessionMode; model?: string; name?: string; inMemory?: boolean; ephemeral?: boolean }
	| { type: "stop_session"; id: string; sessionId: string }
	| { type: "delete_session"; id: string; sessionId: string }
	| { type: "rename_session"; id: string; sessionId: string; name: string }
	| { type: "fork_session"; id: string; sourceSessionId: string; upToEntryId?: string; excludeTarget?: boolean; name?: string }
	| { type: "update_session_workspace"; id: string; sessionId: string; cwd: string }
	| { type: "subscribe"; id: string; sessionId: string; sinceSeq?: number }
	| { type: "unsubscribe"; id: string; sessionId: string }
	| { type: "rpc"; id: string; sessionId: string; command: unknown }
	| { type: "app"; id: string; op: unknown };

export type ServerResponse<T = unknown> =
	| { type: "response"; id: string; ok: true; data: T }
	| { type: "response"; id: string; ok: false; error: string };

export type ServerEvent = {
	type: "event";
	sessionId: string;
	/** Monotonic per-session cursor; clients resume with it after a reconnect. */
	seq?: number;
	event: unknown;
};

export type ServerMessage = ServerResponse | ServerEvent;

export function parseClientRequest(value: unknown): ClientRequest {
	if (!value || typeof value !== "object") throw new Error("request must be an object");
	const request = value as Record<string, unknown>;
	if (typeof request.id !== "string" || typeof request.type !== "string") {
		throw new Error("request requires string id and type fields");
	}
	const requireString = (key: string): void => {
		if (typeof request[key] !== "string") throw new Error(`request requires string ${key}`);
	};
	switch (request.type) {
		case "health":
		case "shutdown":
		case "list_sessions":
			return request as ClientRequest;
		case "create_session":
			requireString("cwd");
			return request as ClientRequest;
		case "stop_session":
		case "delete_session":
		case "subscribe":
		case "unsubscribe":
			requireString("sessionId");
			return request as ClientRequest;
		case "rename_session":
			requireString("sessionId");
			requireString("name");
			return request as ClientRequest;
		case "fork_session":
			requireString("sourceSessionId");
			return request as ClientRequest;
		case "update_session_workspace":
			requireString("sessionId");
			requireString("cwd");
			return request as ClientRequest;
		case "rpc":
			requireString("sessionId");
			if (!("command" in request)) throw new Error("request requires command");
			return request as ClientRequest;
		case "app":
			if (!("op" in request)) throw new Error("request requires op");
			return request as ClientRequest;
		default:
			throw new Error(`unsupported request type: ${request.type}`);
	}
}
