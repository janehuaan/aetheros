/**
 * Bounded per-session event replay for reconnecting clients.
 *
 * The daemon is the only producer; a client that lost its subscription socket
 * resumes with the last sequence it saw. If the cursor fell out of the retained
 * window (or belongs to a previous daemon life), the client gets an explicit
 * resync marker instead of silently missing events.
 */
export type EventReplayBufferOptions = { limit?: number; maxBytes?: number; maxSessions?: number };

type ReplayEntry = { seq: number; event: unknown; size: number };
type ReplayStream = { nextSeq: number; entries: ReplayEntry[]; bytes: number };

export function createEventReplayBuffer(options: EventReplayBufferOptions = {}) {
	const limit = Math.max(1, Math.trunc(options.limit ?? 500));
	const maxBytes = Math.max(1024, Math.trunc(options.maxBytes ?? 2 * 1024 * 1024));
	const maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? 32));
	const streams = new Map<string, ReplayStream>();

	function remember(sessionId: string, event: unknown): number {
		const existing = streams.get(sessionId);
		const stream = existing ?? { nextSeq: 1, entries: [], bytes: 0 };
		// Re-insert so the session cap evicts the least recently active session.
		if (existing) streams.delete(sessionId);
		const seq = stream.nextSeq++;
		const size = Math.max(0, JSON.stringify(event)?.length ?? 0);
		stream.entries.push({ seq, event, size });
		stream.bytes += size;
		// Keep at least the newest entry so the cursor stays meaningful even for one huge event.
		while (stream.entries.length > limit || (stream.bytes > maxBytes && stream.entries.length > 1)) {
			const removed = stream.entries.shift();
			if (!removed) break;
			stream.bytes -= removed.size;
		}
		streams.set(sessionId, stream);
		while (streams.size > maxSessions) {
			const oldest = streams.keys().next().value;
			if (oldest === undefined) break;
			streams.delete(oldest);
		}
		return seq;
	}

	function replay(sessionId: string, sinceSeq: number, write: (frame: string) => void): void {
		const stream = streams.get(sessionId);
		const latest = stream ? stream.nextSeq - 1 : 0;
		const oldest = stream?.entries[0]?.seq;
		// A cursor newer than the daemon (restart) or older than the retained window cannot resume.
		const gap = sinceSeq > latest || (oldest !== undefined && sinceSeq < oldest - 1);
		const send = (seq: number, event: unknown) => write(`${JSON.stringify({ type: "event", sessionId, seq, event })}\n`);
		if (gap) {
			send(latest, { type: "stream_resync_required", reason: "event_replay_gap" });
			return;
		}
		for (const entry of stream?.entries ?? []) {
			if (entry.seq <= sinceSeq) continue;
			// Pending approvals have their own durable replay path; sending them twice would duplicate cards.
			const type = entry.event && typeof entry.event === "object" ? (entry.event as { type?: unknown }).type : undefined;
			if (type === "jev_confirmation_requested" || type === "jev_confirmation_resolved") continue;
			send(entry.seq, entry.event);
		}
	}

	function forget(sessionId: string): void {
		streams.delete(sessionId);
	}

	return { remember, replay, forget };
}

export const sessionEventReplay = createEventReplayBuffer();
