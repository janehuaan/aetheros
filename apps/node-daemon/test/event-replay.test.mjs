import assert from "node:assert/strict";
import { test } from "vitest";

const frames = (written) => written.map((frame) => JSON.parse(frame));

test("replays only events after the client cursor", async () => {
	const { createEventReplayBuffer } = await import("../dist/event-replay.js");
	const buffer = createEventReplayBuffer();
	assert.equal(buffer.remember("s1", { type: "a" }), 1);
	assert.equal(buffer.remember("s1", { type: "b" }), 2);
	assert.equal(buffer.remember("s1", { type: "c" }), 3);
	const written = [];
	buffer.replay("s1", 1, (frame) => written.push(frame));
	assert.deepEqual(frames(written).map((frame) => [frame.seq, frame.event.type]), [[2, "b"], [3, "c"]]);
	written.length = 0;
	buffer.replay("s1", 3, (frame) => written.push(frame));
	assert.deepEqual(written, []);
});

test("asks for a resync when the cursor is newer than the daemon or older than the window", async () => {
	const { createEventReplayBuffer } = await import("../dist/event-replay.js");
	const buffer = createEventReplayBuffer({ limit: 3 });
	for (const type of ["a", "b", "c", "d", "e"]) buffer.remember("s1", { type });
	const written = [];
	buffer.replay("s1", 1, (frame) => written.push(frame));
	const [resync] = frames(written);
	assert.equal(resync.seq, 5);
	assert.deepEqual(resync.event, { type: "stream_resync_required", reason: "event_replay_gap" });
	written.length = 0;
	buffer.replay("s1", 99, (frame) => written.push(frame));
	assert.equal(frames(written)[0].event.type, "stream_resync_required");
});

test("keeps approval events on their durable replay path and bounds sessions", async () => {
	const { createEventReplayBuffer } = await import("../dist/event-replay.js");
	const buffer = createEventReplayBuffer({ maxSessions: 1 });
	buffer.remember("s1", { type: "jev_confirmation_requested", requestId: "r1" });
	buffer.remember("s1", { type: "jev_confirmation_resolved", requestId: "r1" });
	buffer.remember("s1", { type: "message_update" });
	const written = [];
	buffer.replay("s1", 0, (frame) => written.push(frame));
	assert.deepEqual(frames(written).map((frame) => [frame.seq, frame.event.type]), [[3, "message_update"]]);

	buffer.remember("s2", { type: "other" });
	written.length = 0;
	buffer.replay("s1", 3, (frame) => written.push(frame));
	assert.equal(frames(written)[0].event.type, "stream_resync_required", "evicted sessions cannot resume");

	buffer.forget("s2");
	written.length = 0;
	buffer.replay("s2", 1, (frame) => written.push(frame));
	assert.equal(frames(written)[0].event.type, "stream_resync_required");
});

test("caps retained bytes and asks the client to resync once old events are evicted", async () => {
	const { createEventReplayBuffer } = await import("../dist/event-replay.js");
	const buffer = createEventReplayBuffer({ maxBytes: 1024 });
	buffer.remember("s1", { type: "big", payload: "x".repeat(2000) });
	buffer.remember("s1", { type: "small" });
	const written = [];
	buffer.replay("s1", 0, (frame) => written.push(frame));
	assert.equal(frames(written)[0].event.type, "stream_resync_required");
});
