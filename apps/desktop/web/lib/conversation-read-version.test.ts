import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { beginConversationRead, claimConversationResync, isLatestConversationRead } from "./conversation-read-version";

describe("conversation read versions", () => {
	it("rejects an older snapshot after a newer read starts", () => {
		const versions = { current: {} as Record<string, number> };
		const older = beginConversationRead(versions, "session-a");
		const newer = beginConversationRead(versions, "session-a");

		expect(isLatestConversationRead(versions, "session-a", older)).toBe(false);
		expect(isLatestConversationRead(versions, "session-a", newer)).toBe(true);
	});

	it("keeps concurrent conversations independent", () => {
		const versions = { current: {} as Record<string, number> };
		const sessionA = beginConversationRead(versions, "session-a");
		const sessionB = beginConversationRead(versions, "session-b");
		beginConversationRead(versions, "session-a");

		expect(isLatestConversationRead(versions, "session-a", sessionA)).toBe(false);
		expect(isLatestConversationRead(versions, "session-b", sessionB)).toBe(true);
	});

	it("coalesces repeated resync markers per conversation", () => {
		const cooldowns = new Map<string, number>();
		expect(claimConversationResync(cooldowns, "session-a", 10_000)).toBe(true);
		expect(claimConversationResync(cooldowns, "session-a", 10_100)).toBe(false);
		expect(claimConversationResync(cooldowns, "session-b", 10_100)).toBe(true);
		expect(claimConversationResync(cooldowns, "session-a", 11_000)).toBe(true);
	});
});

describe("conversation stream subscription lifecycle", () => {
	it("registers application event listeners once while using the latest handlers", () => {
		const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
		const listener = app.indexOf("const unsubNavigate = desktopApi.onNavigate");
		const effectStart = app.lastIndexOf("useEffect(() => {", listener);
		const effectEnd = app.indexOf("}, []);", listener);
		const effect = app.slice(effectStart, effectEnd);

		expect(listener).toBeGreaterThan(-1);
		expect(effectStart).toBeGreaterThan(-1);
		expect(effectEnd).toBeGreaterThan(listener);
		expect(effect).toContain("appEventHandlersRef.current.onNewConversation()");
		expect(effect).toContain("appEventHandlersRef.current.selectConversation(id)");
		expect(effect).toContain("appEventHandlersRef.current.sendMessage(");
	});

	it("keeps polling cleanup from unsubscribing the event stream", () => {
		const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
		const watcherStart = app.indexOf(".watchConversation(selectedInstanceId)");
		const watcherEnd = app.indexOf("}, [selectedInstanceId]);", watcherStart);
		const pollStart = app.indexOf("const poll = async () =>", watcherEnd);
		const pollEnd = app.indexOf("}, [selectedInstanceId, optimisticMessage", pollStart);

		expect(watcherStart).toBeGreaterThan(-1);
		expect(watcherEnd).toBeGreaterThan(watcherStart);
		expect(pollStart).toBeGreaterThan(watcherEnd);
		expect(pollEnd).toBeGreaterThan(pollStart);
		expect(app.slice(watcherStart, watcherEnd)).toContain("stopWatchingConversation(selectedInstanceId)");
		expect(app.slice(pollStart, pollEnd)).not.toMatch(/stopWatchingConversation\(|stopConversationStream\(/);
	});

	it("marks the stream connected when resync confirms events resumed", () => {
		const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
		const resyncStart = app.indexOf('if (eventType === "stream_resync_required")');
		const resyncEnd = app.indexOf("const isMatch =", resyncStart);

		expect(resyncStart).toBeGreaterThan(-1);
		expect(resyncEnd).toBeGreaterThan(resyncStart);
		const resync = app.slice(resyncStart, resyncEnd);
		expect(resync).toContain("setStreamConnectedInstanceId(sessionId)");
		expect(resync).toContain("syncQueuedFollowUps(sessionId)");
		expect(resync).toContain("restoreStreamingMessage(next, snapshot, current)");
		expect(resync).toContain("snapshot.tools");
		expect(resync).toContain('applySession({ type: "tools-resumed", tools: resumedTools })');
	});

	it("reconciles the optimistic stop if the daemon rejects abort", () => {
		const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
		const abortStart = app.indexOf("function abortConversation(");
		const abortEnd = app.indexOf("async function changeConversationMode", abortStart);
		const abort = app.slice(abortStart, abortEnd);
		const failure = abort.slice(abort.indexOf(".catch((caught: unknown) => {"));

		expect(abortStart).toBeGreaterThan(-1);
		expect(abortEnd).toBeGreaterThan(abortStart);
		expect(failure).toContain("getConversation(instanceId)");
		expect(failure).toContain("setStreamingInstances");
		expect(failure).toContain("syncQueuedFollowUps(instanceId)");
	});
});
