import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

const mode = async (path) => (await stat(path)).mode & 0o777;

test("the daemon data directory, database, and agent config stay owner-only", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-permissions-test-"));
	const dataDir = join(isolated, "data");
	const previous = process.env.AETHER_DIR;
	process.env.AETHER_DIR = dataDir;
	try {
		const [{ initializeNodeDatabase }, config] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/conversation-config.js"),
		]);
		await initializeNodeDatabase();
		assert.equal(await mode(dataDir), 0o700);
		assert.equal(await mode(join(dataDir, "aether.db")), 0o600);

		await config.saveUserProfile({ name: "permission-test" });
		assert.equal(await mode(join(dataDir, "agent")), 0o700);
		assert.equal(await mode(join(dataDir, "agent", "profile.json")), 0o600);
	} finally {
		if (previous === undefined) delete process.env.AETHER_DIR; else process.env.AETHER_DIR = previous;
		await rm(isolated, { recursive: true, force: true });
	}
});
