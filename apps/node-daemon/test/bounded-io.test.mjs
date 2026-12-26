import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";

test("execFileBounded force-kills a helper that ignores SIGTERM", async () => {
	const { execFileBounded } = await import("../dist/bounded-io.js");
	const started = Date.now();
	await assert.rejects(
		execFileBounded(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { timeout: 300 }),
		(error) => error?.killed === true || error?.signal === "SIGKILL",
	);
	assert.ok(Date.now() - started < 5000, `helper survived the deadline for ${Date.now() - started}ms`);
});

test("fetchBounded aborts a request that never responds", async () => {
	const { fetchBounded } = await import("../dist/bounded-io.js");
	const server = createServer(() => { /* never respond */ });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	try {
		await assert.rejects(
			fetchBounded(`http://127.0.0.1:${port}/`, {}, 250),
			(error) => error?.name === "TimeoutError" || error?.name === "AbortError",
		);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("withDeadline releases a shared guard when work never settles", async () => {
	const { withDeadline } = await import("../dist/bounded-io.js");
	const started = Date.now();
	await assert.rejects(
		withDeadline(new Promise(() => { /* never settles */ }), 100, "stuck refresh"),
		/stuck refresh timed out after 100ms/,
	);
	assert.ok(Date.now() - started < 2000, `deadline took ${Date.now() - started}ms`);
	assert.equal(await withDeadline(Promise.resolve("ok"), 100, "fast work"), "ok");
});
