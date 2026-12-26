import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import { createSqliteUnitOfWork } from "./persistence.js";
import { acknowledgeRuntimeOutbox, claimRuntimeOutbox, deferRuntimeOutbox } from "./world-model-ops.js";
import { withDeadline } from "./bounded-io.js";

export type RuntimeSignal<T = unknown> = {
	kind: "signal";
	id: string;
	name: string;
	source: string;
	occurredAt: string;
	payload: T;
};

export type RuntimeCommand<T = unknown> = {
	kind: "command";
	id: string;
	name: string;
	principalId: string;
	idempotencyKey: string;
	acceptedAt: string;
	payload: T;
};

export type RuntimeEvent<T = unknown> = {
	kind: "event";
	id: string;
	topic: string;
	aggregateId: string;
	createdAt: string;
	payload: T;
	attempts: number;
};

type SignalHandler = (signal: RuntimeSignal) => void | Promise<void>;
type EventHandler = (event: RuntimeEvent) => void | Promise<void>;
const signalHandlers = new Map<string, Set<SignalHandler>>();
const eventHandlers = new Map<string, Set<EventHandler>>();
let dispatching = false;

export function createRuntimeCommand<T>(input: { id: string; name: string; principalId: string; idempotencyKey?: string; payload: T }): RuntimeCommand<T> {
	const id = input.id.trim();
	const name = input.name.trim();
	const principalId = input.principalId.trim();
	const idempotencyKey = input.idempotencyKey?.trim() || id;
	if (!id || id.length > 200 || !name || name.length > 200 || !principalId || principalId.length > 200) throw new Error("Runtime command requires a bounded id, name, and principal");
	if (!idempotencyKey || idempotencyKey.length > 300) throw new Error("Runtime command idempotency key must be between 1 and 300 characters");
	return {
		kind: "command",
		id,
		name,
		principalId,
		idempotencyKey,
		acceptedAt: new Date().toISOString(),
		payload: input.payload,
	};
}

/** Execute a synchronous, domain-idempotent command through the durable Inbox. */
export function executeIdempotentRuntimeCommand<T, R>(command: RuntimeCommand<T>, handler: (payload: T) => R): R {
	const source = command.principalId;
	const idempotencyKey = `${command.principalId}:${command.name}:${command.idempotencyKey}`;
	const payloadJson = JSON.stringify({ name: command.name, principalId: command.principalId, payload: command.payload }) ?? "null";
	if (Buffer.byteLength(payloadJson) > 1024 * 1024) throw new Error("Runtime command payload exceeds 1 MiB");
	const db = openRuntimeDatabase();
	let inboxEventId = command.id;
	try {
		db.exec("BEGIN IMMEDIATE");
		const byId = db.prepare("SELECT event_id AS eventId,source,idempotency_key AS idempotencyKey,payload_json AS payloadJson,result_json AS resultJson FROM runtime_inbox WHERE event_id=?").get(command.id) as RuntimeInboxRow | undefined;
		const byKey = db.prepare("SELECT event_id AS eventId,source,idempotency_key AS idempotencyKey,payload_json AS payloadJson,result_json AS resultJson FROM runtime_inbox WHERE idempotency_key=?").get(idempotencyKey) as RuntimeInboxRow | undefined;
		if (byId && byKey && byId.eventId !== byKey.eventId) throw new Error("Runtime command id and idempotency key refer to different admissions");
		const existing = byId ?? byKey;
		if (existing) {
			if (existing.source !== source || existing.idempotencyKey !== idempotencyKey || existing.payloadJson !== payloadJson) throw new Error("Runtime command idempotency key was reused with different input");
			inboxEventId = existing.eventId;
			if (existing.resultJson !== null) {
				const cached = JSON.parse(existing.resultJson) as R;
				db.exec("COMMIT");
				return cached;
			}
		} else {
			const accepted = createSqliteUnitOfWork(db).runtimeInbox.accept({ eventId: command.id, source, idempotencyKey, payloadJson, receivedAt: command.acceptedAt });
			if (!accepted) throw new Error("Runtime command admission conflicted with an existing Inbox entry");
		}
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }

	// Handlers used here are synchronous and domain-idempotent. If the daemon exits
	// before the result is stored, the same Inbox item is replayed after restart.
	const result = handler(command.payload);
	const resultJson = JSON.stringify(result) ?? "null";
	if (Buffer.byteLength(resultJson) > 1024 * 1024) throw new Error("Runtime command result exceeds 1 MiB");
	const finishDb = openRuntimeDatabase();
	try {
		finishDb.exec("BEGIN IMMEDIATE");
		const current = finishDb.prepare("SELECT result_json AS resultJson FROM runtime_inbox WHERE event_id=?").get(inboxEventId) as { resultJson: string | null } | undefined;
		if (!current) throw new Error("Runtime command Inbox entry disappeared before completion");
		if (current.resultJson !== null) {
			finishDb.exec("COMMIT");
			return JSON.parse(current.resultJson) as R;
		}
		finishDb.prepare("UPDATE runtime_inbox SET result_json=?,processed_at=? WHERE event_id=? AND processed_at IS NULL")
			.run(resultJson, new Date().toISOString(), inboxEventId);
		finishDb.exec("COMMIT");
		return result;
	} catch (error) {
		try { finishDb.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { finishDb.close(); }
}

export function recoverPendingRuntimeCommands(handlers: Record<string, (payload: any) => unknown>): { recovered: number; failed: number } {
	const db = openRuntimeDatabase();
	let pending: Array<{ eventId: string; source: string; idempotencyKey: string; payloadJson: string; receivedAt: string }>;
	try {
		pending = db.prepare(`SELECT event_id AS eventId,source,idempotency_key AS idempotencyKey,payload_json AS payloadJson,received_at AS receivedAt
			FROM runtime_inbox WHERE processed_at IS NULL ORDER BY received_at,event_id`).all() as typeof pending;
	} finally { db.close(); }
	let recovered = 0;
	let failed = 0;
	for (const row of pending) {
		try {
			const admission = JSON.parse(row.payloadJson) as { name?: unknown; principalId?: unknown; payload?: unknown };
			if (typeof admission.name !== "string" || typeof admission.principalId !== "string") continue;
			const handler = handlers[admission.name];
			if (!handler) continue;
			const prefix = `${admission.principalId}:${admission.name}:`;
			if (!row.idempotencyKey.startsWith(prefix)) throw new Error("Runtime Inbox idempotency scope is malformed");
			const command: RuntimeCommand<unknown> = {
				kind: "command", id: row.eventId, name: admission.name, principalId: admission.principalId,
				idempotencyKey: row.idempotencyKey.slice(prefix.length), acceptedAt: row.receivedAt, payload: admission.payload,
			};
			executeIdempotentRuntimeCommand(command, handler);
			recovered += 1;
		} catch (error) {
			failed += 1;
			console.error(`[runtime-command] recovery failed for ${row.eventId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { recovered, failed };
}

type RuntimeInboxRow = { eventId: string; source: string; idempotencyKey: string; payloadJson: string; resultJson: string | null };

function openRuntimeDatabase(): DatabaseSync {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	return db;
}

export function subscribeRuntimeSignal(name: string, handler: SignalHandler): () => void {
	const handlers = signalHandlers.get(name) ?? new Set<SignalHandler>();
	handlers.add(handler);
	signalHandlers.set(name, handlers);
	return () => { handlers.delete(handler); if (handlers.size === 0) signalHandlers.delete(name); };
}

export function subscribeRuntimeEvent(topic: string, handler: EventHandler): () => void {
	const handlers = eventHandlers.get(topic) ?? new Set<EventHandler>();
	handlers.add(handler);
	eventHandlers.set(topic, handlers);
	return () => { handlers.delete(handler); if (handlers.size === 0) eventHandlers.delete(topic); };
}

export async function publishRuntimeSignal<T>(name: string, source: string, payload: T): Promise<RuntimeSignal<T>> {
	const signal: RuntimeSignal<T> = { kind: "signal", id: randomUUID(), name, source, occurredAt: new Date().toISOString(), payload };
	await Promise.all([...(signalHandlers.get(name) ?? [])].map((handler) => handler(signal)));
	return signal;
}

async function deliverRuntimeEvent(event: RuntimeEvent, emit: (event: RuntimeEvent) => void): Promise<void> {
	const handlers = [...(eventHandlers.get(event.topic) ?? []), ...(eventHandlers.get("*") ?? [])];
	await Promise.all(handlers.map((handler) => handler(event)));
	emit(event);
}

export async function dispatchRuntimeOutboxOnce(emit: (event: RuntimeEvent) => void = () => undefined): Promise<number> {
	if (dispatching) return 0;
	dispatching = true;
	try {
		const events = claimRuntimeOutbox("os-runtime-event-bus", 100, 30_000) as RuntimeEvent[];
		let delivered = 0;
		for (const event of events) {
			try {
				await withDeadline(deliverRuntimeEvent(event, emit), 60_000, `runtime event ${event.id} delivery`);
				if (acknowledgeRuntimeOutbox(event.id, "os-runtime-event-bus")) delivered += 1;
			} catch (error) {
				const exponent = Math.min(5, Math.max(0, event.attempts - 1));
				const retryDelayMs = Math.min(30_000, 1_000 * 2 ** exponent);
				deferRuntimeOutbox(event.id, "os-runtime-event-bus", retryDelayMs);
				console.error(`[runtime-events] event ${event.id} failed; retry in ${retryDelayMs}ms: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return delivered;
	} finally { dispatching = false; }
}

export function startRuntimeEventDispatcher(emit: (event: RuntimeEvent) => void, pollIntervalMs = 500): void {
	const poll = async (): Promise<void> => {
		try { await dispatchRuntimeOutboxOnce(emit); }
		catch (error) { console.error(`[runtime-events] dispatch failed; outbox lease will retry: ${error instanceof Error ? error.message : String(error)}`); }
	};
	const timer = setInterval(() => void poll(), Math.max(100, pollIntervalMs));
	timer.unref();
	void poll();
}
