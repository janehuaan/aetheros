import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, vi } from "vitest";

vi.mock("undici", async (importOriginal) => ({ ...await importOriginal(), fetch: (...args) => globalThis.fetch(...args) }));

async function withWebTools(prefix, run) {
	const isolated = await mkdtemp(join(tmpdir(), prefix));
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(workspace);
		const [{ initializeNodeDatabase }, { beginExecutionMandate }, { createWebTools }] = await Promise.all([
			import("../dist/database.js"), import("../dist/authorization-ops.js"), import("../dist/agent/web-tools.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await beginExecutionMandate({ source: prefix, cwd: workspace, objective: "Look up a public page", codingMode: false });
		await run(createWebTools(workspace, mandateId));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}

test("Pi sends web tools and current capability guidance to the provider", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-web-provider-"));
	const cwd = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	let received;
	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += chunk;
		received = JSON.parse(raw);
		response.writeHead(200, { "content-type": "text/event-stream" });
		const base = { id: "web-provider", object: "chat.completion.chunk", created: 1, model: "test-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	try {
		await mkdir(cwd);
		await mkdir(join(process.env.AETHER_DIR, "agent"), { recursive: true });
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { writeFile } = await import("node:fs/promises");
		await writeFile(join(process.env.AETHER_DIR, "agent", "models.json"), JSON.stringify({ providers: { mock: { name: "Mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test-only", models: [{ id: "test-model" }] } } }));
		const [{ initializeNodeDatabase }, { runPiTurn }] = await Promise.all([import("../dist/database.js"), import("../dist/agent/pi.js")]);
		await initializeNodeDatabase();
		await runPiTurn({ cwd, prompt: "Search the web", model: { providerId: "mock", modelId: "test-model" }, extensionsEnabled: false });
		assert.ok(received.tools.some((tool) => tool.function.name === "web_search"));
		assert.ok(received.tools.some((tool) => tool.function.name === "web_fetch"));
		for (const name of ["browser", "calendar", "reminder_create", "task_status", "task_set_paused", "task_cancel_run"]) {
			assert.ok(received.tools.some((tool) => tool.function.name === name), `${name} must reach the provider`);
		}
		assert.match(JSON.stringify(received.messages), /Previous conversation claims that web search/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("Pi web tools search, fetch, and reject local URLs through a read mandate", async () => {
	await withWebTools("aether-web-tools-", async (tools) => {
		assert.deepEqual(tools.map((tool) => tool.name), ["web_search", "web_fetch"]);
		const requested = [];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			requested.push(String(url));
			if (String(url).includes("news.google.com/rss/search")) return new Response("<rss><channel></channel></rss>");
			if (String(url).includes("bing.com")) return new Response('<rss><channel><item><title>Example &amp; Test</title><link>https://example.com/</link><description>Public result</description></item></channel></rss>');
			return new Response("<html><body><h1>Example Domain</h1></body></html>");
		});
		try {
			const searched = await tools[0].execute("search", { query: "example" });
			assert.match(searched.content[0].text, /Example & Test/);
			assert.match(searched.content[0].text, /https:\/\/example.com\//);
			assert.match(requested[0] ?? "", /news\.google\.com\/rss\/search/, "the query-carrying news feed is asked first");
			const fetched = await tools[1].execute("fetch", { url: "https://example.com/" });
			assert.match(fetched.content[0].text, /Example Domain/);
			const rejected = await tools[1].execute("local", { url: "https://127.0.0.1/" });
			assert.equal(rejected.isError, true);
			assert.equal(fetchMock.mock.calls.length, 3, "two feeds plus one page");
		} finally { fetchMock.mockRestore(); }
	});
});

test("the news feed carries dates, and web_fetch turns a news wrapper into the publisher page", async () => {
	await withWebTools("aether-web-news-", async ([search, fetchPage]) => {
		const posts = [];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
			const href = decodeURIComponent(String(url));
			if (href.includes("news.google.com/rss/search")) {
				return new Response('<rss><channel><item><title>Rust 1.90 ships &amp; lands</title><link>https://news.google.com/rss/articles/WRAPPER?oc=5</link><description>&lt;a href="https://news.google.com"&gt;Rust 1.90 ships&lt;/a&gt;</description><pubDate>Thu, 18 Sep 2025 07:00:00 GMT</pubDate></item></channel></rss>');
			}
			if (href.includes("/rss/articles/WRAPPER")) {
				return new Response('<html><body><c-wiz data-n-a-id="WRAPPER" data-n-a-ts="1796340775" data-n-a-sg="SIGNATURE"></c-wiz></body></html>');
			}
			if (href.includes("batchexecute")) {
				posts.push(init);
				return new Response(')]}\'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://publisher.example/rust-190\\",1]",null,null,null,""]]');
			}
			if (href.includes("publisher.example/rust-190")) return new Response("<html><body><h1>Rust 1.90</h1><p>Workspace publishing support.</p></body></html>");
			throw new Error(`unexpected request: ${href}`);
		});
		try {
			const searched = await search.execute("search", { query: "rust 1.90 release" });
			assert.match(searched.content[0].text, /Rust 1\.90 ships & lands/);
			assert.match(searched.content[0].text, /Thu, 18 Sep 2025 07:00:00 GMT/, "the publication date reaches the model");
			assert.doesNotMatch(searched.content[0].text, /&lt;a|&nbsp;/, "feed markup is stripped, not passed through");

			const fetched = await fetchPage.execute("fetch", { url: "https://news.google.com/rss/articles/WRAPPER?oc=5" });
			assert.match(fetched.content[0].text, /^https:\/\/publisher\.example\/rust-190/, "the wrapper is reported as the publisher URL");
			assert.match(fetched.content[0].text, /Workspace publishing support/);
			assert.equal(posts.length, 1, "the wrapper is resolved exactly once");
			assert.equal(posts[0].method, "POST");
		} finally { fetchMock.mockRestore(); }
	});
});

test("off-topic results are flagged instead of being passed off as answers", async () => {
	await withWebTools("aether-web-offtopic-", async ([search]) => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const href = String(url);
			if (href.includes("news.google.com/rss/search")) return new Response("<rss><channel></channel></rss>");
			if (href.includes("bing.com")) return new Response('<rss><channel><item><title>Microsoft – AI, Cloud, Productivity</title><link>https://www.microsoft.com/en-us</link><description>Shop Microsoft 365, Copilot, Teams, Xbox and Windows.</description></item></channel></rss>');
			throw new Error(`unexpected request: ${href}`);
		});
		try {
			const searched = await search.execute("search", { query: "microsoft authenticator backup accountlist.json" });
			assert.equal(searched.isError, undefined, "results are still returned, but labelled");
			assert.match(searched.content[0].text, /^Search quality warning: Bing matched only 0\/1/);
			assert.match(searched.content[0].text, /Verify each one with web_fetch/);
			assert.match(searched.content[0].text, /https:\/\/www\.microsoft\.com\/en-us/);
		} finally { fetchMock.mockRestore(); }
	});
});

test("web_fetch follows redirects, caps the hop count, and refuses to hop into the machine", async () => {
	await withWebTools("aether-web-redirect-", async ([, fetchPage]) => {
		let loopHits = 0;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const href = String(url);
			if (href === "https://example.com/start") return new Response(null, { status: 302, headers: { location: "/final" } });
			if (href === "https://example.com/final") return new Response("<html><body><p>Moved content</p></body></html>");
			if (href === "https://example.com/loop") { loopHits += 1; return new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }); }
			if (href === "https://example.com/to-private") return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/admin" } });
			if (href === "https://example.com/to-plain-http") return new Response(null, { status: 302, headers: { location: "http://example.com/plain" } });
			throw new Error(`unexpected request: ${href}`);
		});
		try {
			const followed = await fetchPage.execute("fetch", { url: "https://example.com/start" });
			assert.match(followed.content[0].text, /^https:\/\/example\.com\/final/);
			assert.match(followed.content[0].text, /Moved content/);

			const looped = await fetchPage.execute("fetch", { url: "https://example.com/loop" });
			assert.equal(looped.isError, true);
			assert.match(looped.content[0].text, /Too many redirects/);
			assert.equal(loopHits, 6, "the first request plus five followed hops");

			const privateHop = await fetchPage.execute("fetch", { url: "https://example.com/to-private" });
			assert.equal(privateHop.isError, true);
			assert.match(privateHop.content[0].text, /A public hostname is required/);

			const plainHttp = await fetchPage.execute("fetch", { url: "https://example.com/to-plain-http" });
			assert.equal(plainHttp.isError, true);
			assert.match(plainHttp.content[0].text, /A public HTTPS URL is required/);
		} finally { fetchMock.mockRestore(); }
	});
});

test("web_fetch retries once on rate limiting, and names a blocked site instead of a bare status", async () => {
	await withWebTools("aether-web-retry-", async ([, fetchPage]) => {
		let attempts = 0;
		let blocked = 0;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const href = String(url);
			if (href === "https://example.com/busy") {
				attempts += 1;
				return attempts === 1 ? new Response("slow down", { status: 429 }) : new Response("<html><body><p>Second attempt</p></body></html>");
			}
			if (href === "https://example.com/blocked") { blocked += 1; return new Response("forbidden", { status: 403 }); }
			throw new Error(`unexpected request: ${href}`);
		});
		try {
			const retried = await fetchPage.execute("fetch", { url: "https://example.com/busy" });
			assert.equal(retried.isError, undefined);
			assert.match(retried.content[0].text, /Second attempt/);
			assert.equal(attempts, 2, "one retry, not a retry storm");

			const refused = await fetchPage.execute("fetch", { url: "https://example.com/blocked" });
			assert.equal(refused.isError, true);
			assert.match(refused.content[0].text, /HTTP 403 \(this site rejects automated clients/);
			assert.equal(blocked, 1, "a 403 is final, not retried");
		} finally { fetchMock.mockRestore(); }
	});
});
