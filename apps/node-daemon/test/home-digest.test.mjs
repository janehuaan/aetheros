import assert from "node:assert/strict";
import { test } from "vitest";

// paths.ts resolves the data directory on first import, so pin it before loading the module.
process.env.AETHER_DIR = "/tmp/aether-home-digest-test-nonexistent";
const digest = await import("../dist/home-digest.js");

const servers = [
	{
		name: "gmail",
		transport: "stdio",
		command: "node",
		args: ["/fake/mcp-email/index.mjs"],
		env: { EMAIL_ACCOUNT_NAME: "gmail", EMAIL_USER: "a@x.com", EMAIL_PASS: "secret" },
		enabled: true,
		disabled: false,
		timeoutMs: 30_000,
	},
	{
		name: "github",
		transport: "http",
		url: "https://api.githubcopilot.com/mcp/",
		headers: { Authorization: "Bearer ghp_test" },
		enabled: true,
		disabled: false,
		timeoutMs: 30_000,
	},
	{
		name: "qq-mail",
		transport: "stdio",
		command: "node",
		args: ["/fake/mcp-email/index.mjs"],
		env: { EMAIL_USER: "b@qq.com", EMAIL_PASS: "secret" },
		enabled: true,
		disabled: false,
		timeoutMs: 30_000,
	},
];

test("parseMailListResponse maps the stdio mail payload and marks unseen mail", () => {
	const text = JSON.stringify([
		{ uid: 11, subject: "设备登录提醒", from: "Notion <notify@notion.com>", date: "2026-11-29T11:21:45.000Z", flags: [] },
		{ uid: 12, subject: "已读的邮件", from: "Ops <ops@x.com>", date: "2026-11-29T10:00:00.000Z", flags: ["\\Seen"] },
		{ uid: 13, subject: "" },
	]);
	const items = digest.parseMailListResponse(text, "gmail");
	assert.equal(items.length, 2);
	assert.equal(items[0].kind, "mail");
	assert.equal(items[0].source, "gmail");
	assert.equal(items[0].title, "设备登录提醒");
	assert.equal(items[0].from, "Notion");
	assert.equal(items[0].unread, true);
	assert.equal(items[1].unread, false);
});

test("parseMailListResponse accepts the current MCP mail_list id/unread shape", () => {
	const text = JSON.stringify([
		{ id: 9962, subject: "Thank you for the year!", from: "Windows Insider Program <x@example.com>", date: "2026-12-23T18:00:03.000Z", unread: true },
		{ id: 9961, subject: "Already read", from: "Ops <ops@example.com>", date: "2026-12-23T15:00:00.000Z", unread: false },
	]);
	const items = digest.parseMailListResponse(text, "QQ 邮箱");
	assert.equal(items.length, 2);
	assert.equal(items[0].id, "mail:QQ 邮箱:9962");
	assert.equal(items[0].unread, true);
	assert.equal(items[1].unread, false);
});

test("parseGithubNotifications maps REST notifications with unread defaulting to true", () => {
	const items = digest.parseGithubNotifications([
		{
			id: 1,
			subject: { title: "Review requested", type: "PullRequest" },
			repository: { full_name: "huaan/aetheros" },
			updated_at: "2026-11-29T12:00:00Z",
			unread: true,
		},
		{
			id: 2,
			subject: { title: "CI passed" },
			repository: { full_name: "huaan/aetheros" },
			updated_at: "2026-11-29T11:00:00Z",
			unread: false,
		},
		{ id: 3, subject: { title: "orphan" } },
	]);
	assert.equal(items.length, 2);
	assert.equal(items[0].kind, "github");
	assert.equal(items[0].from, "huaan/aetheros");
	assert.equal(items[0].url, "https://github.com/notifications");
	assert.equal(items[0].unread, true);
	assert.equal(items[1].unread, false);
});

test("parseGithubIssues is the fallback shape when the token cannot read notifications", () => {
	const items = digest.parseGithubIssues([
		{
			id: 9,
			title: "fix(daemon): grant screen capture",
			html_url: "https://github.com/huaan/aetheros/pull/9",
			repository_url: "https://api.github.com/repos/huaan/aetheros",
			updated_at: "2026-11-29T12:00:00Z",
		},
		{ id: 10 },
	]);
	assert.equal(items.length, 1);
	assert.equal(items[0].kind, "github");
	assert.equal(items[0].from, "huaan/aetheros");
	assert.equal(items[0].url, "https://github.com/huaan/aetheros/pull/9");
});

test("parseCalendarEvents maps today's events and drops untitled ones", () => {
	const items = digest.parseCalendarEvents({
		items: [
			{ id: "e1", summary: "周会", htmlLink: "https://calendar.google.com/e1", start: { dateTime: "2026-11-30T09:00:00+08:00" } },
			{ id: "e2", summary: "全天事件", start: { date: "2026-11-30" } },
			{ id: "e3" },
		],
	});
	assert.equal(items.length, 2);
	assert.equal(items[0].kind, "calendar");
	assert.equal(items[0].source, "Google 日历");
	assert.equal(items[0].at, "2026-11-30T09:00:00+08:00");
	assert.equal(items[1].at, "2026-11-30");
});

test("getHomeDigest merges sources, ranks unread first, records per-source errors, and caches", async () => {
	let mailCalls = 0;
	let githubCalls = 0;
	digest.resetHomeDigestCache();
	const result = await digest.getHomeDigest({
		listServers: async () => {
			mailCalls += 1;
			return servers;
		},
		fetchJson: async (url) => {
			githubCalls += 1;
			assert.ok(url.startsWith("https://api.github.com/notifications"));
			throw new Error("HTTP 502");
		},
		readAppToken: async () => null,
		// The stdio mail MCP would need a real process; stub the whole mail loader path
		// by pointing at a server whose command fails fast, then assert the error is recorded.
	});
	assert.equal(result.counts.github, 0);
	assert.equal(result.errors["GitHub"], "HTTP 502");
	// qq-mail has no EMAIL_ACCOUNT_NAME, so its tool name falls back to the server name, and
	// each mailbox reports its own failure instead of collapsing into one.
	assert.ok(Object.keys(result.errors).some((key) => key.startsWith("邮件 · ")));

	// Cached second call does not re-invoke loaders.
	const before = mailCalls + githubCalls;
	const cached = await digest.getHomeDigest({ listServers: async () => { mailCalls += 1; return servers; }, fetchJson: async () => { githubCalls += 1; return []; }, readAppToken: async () => null });
	assert.equal(mailCalls + githubCalls, before);
	assert.deepEqual(cached.counts, result.counts);
	digest.resetHomeDigestCache();
});

test("getHomeDigest caps each kind, orders by time, and surfaces calendar when token exists", async () => {
	digest.resetHomeDigestCache();
	const result = await digest.getHomeDigest({
		listServers: async () => [{
			name: "github",
			transport: "http",
			url: "https://api.githubcopilot.com/mcp/",
			headers: { Authorization: "Bearer ghp_live" },
			enabled: true,
			disabled: false,
			timeoutMs: 30_000,
		}],
		fetchJson: async (url, init) => {
			if (url.includes("api.github.com")) {
				assert.equal(init?.headers?.Authorization, "Bearer ghp_live");
				return [
					{ id: 2, subject: { title: "older read" }, repository: { full_name: "a/b" }, updated_at: "2026-11-29T11:00:00Z", unread: false },
					{ id: 1, subject: { title: "newer unread" }, repository: { full_name: "a/b" }, updated_at: "2026-11-29T12:00:00Z", unread: true },
				];
			}
			return { items: [{ id: "e1", summary: "周会", start: { dateTime: "2026-11-30T09:00:00+08:00" } }] };
		},
		readAppToken: async (appId) => (appId === "google-calendar" ? { accessToken: "ya29.test" } : null),
	});
	assert.equal(result.counts.github, 2);
	assert.equal(result.counts.calendar, 1);
	assert.equal(result.unreadCount, 1);
	// Newest first: the 09:00+08:00 event is 01:00Z the next day, so it leads the list.
	assert.equal(result.items[0].kind, "calendar");
	assert.equal(result.items[1].title, "newer unread");
	assert.equal(result.items[2].title, "older read");
	digest.resetHomeDigestCache();
});

test("watchHomeDigest pushes on subscribe, throttles, and reacts to world signals", async () => {
	digest.resetHomeDigestCache();
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	let clock = Date.parse("2026-11-29T12:00:00Z");
	let handler;
	let subscribed = 0;
	const delivered = [];
	const stop = digest.watchHomeDigest((snapshot) => delivered.push(snapshot), {
		subscribeSignal: (next) => {
			subscribed += 1;
			handler = next;
			return () => { handler = undefined; };
		},
		now: () => clock,
		listServers: async () => [{
			name: "github",
			transport: "http",
			url: "https://api.githubcopilot.com/mcp/",
			headers: { Authorization: "Bearer ghp_watch" },
			enabled: true,
			disabled: false,
			timeoutMs: 30_000,
		}],
		fetchJson: async () => [{
			id: 1,
			subject: { title: "PR waiting on review" },
			repository: { full_name: "a/b" },
			updated_at: "2026-11-29T11:00:00Z",
			unread: true,
		}],
		readAppToken: async () => null,
	});
	await sleep(60);
	assert.equal(subscribed, 1);
	assert.ok(delivered.length >= 1, "the surface gets a snapshot right away");

	const before = delivered.length;
	handler();
	await sleep(40);
	assert.equal(delivered.length, before, "a fresh snapshot is not re-pushed on every world signal");

	clock += 130_000;
	handler();
	await sleep(80);
	assert.ok(delivered.length > before, "a stale snapshot refreshes when perception reports a change");
	assert.equal(delivered.at(-1).items[0].title, "PR waiting on review");

	stop();
	assert.equal(handler, undefined, "unwatching releases the world-signal subscription");
	digest.resetHomeDigestCache();
});
