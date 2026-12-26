import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("macos-sensors parsers aggregate app RSS, parse APFS df, and parse pmset battery", async () => {
	const sensors = await import("../dist/macos-sensors.js");

	const psOut = [
		"  101  512000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"  102 1024000 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)",
		"  205  204800 /Applications/Antigravity.app/Contents/MacOS/Antigravity",
		"  309   10240 /sbin/launchd",
	].join("\n");
	const procs = sensors.parsePsMemoryOutput(psOut, 3);
	assert.equal(procs.length, 3);
	assert.equal(procs[0].name, "Google Chrome");
	assert.equal(procs[0].rssMb, 1500);
	assert.equal(procs[0].processCount, 2);
	assert.equal(procs[0].pid, 102);
	assert.equal(procs[1].name, "Antigravity");
	assert.equal(procs[1].rssMb, 200);

	const dfOut = [
		"Filesystem   1024-blocks      Used Available Capacity iused      ifree %iused  Mounted on",
		"/dev/disk1s1   488245288 164626128 301239200    36% 2462006 3012392000    0%   /System/Volumes/Data",
	].join("\n");
	const disk = sensors.parseDfKilobytesOutput(dfOut, "2026-11-25T14:00:00.000Z");
	assert.ok(disk);
	assert.equal(disk.usedPercent, 36);
	assert.equal(disk.mountPoint, "/System/Volumes/Data");
	assert.ok(disk.totalGb > 460 && disk.totalGb < 470);
	assert.ok(disk.availableGb > 280 && disk.availableGb < 290);

	const battAc = sensors.parsePmsetBatteryOutput("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t79%; AC attached; not charging present: true");
	assert.equal(battAc.hasBattery, true);
	assert.equal(battAc.percent, 79);
	assert.equal(battAc.powerSource, "ac");
	assert.equal(battAc.charging, false);

	const battCharging = sensors.parsePmsetBatteryOutput("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t42%; charging; 1:15 remaining present: true");
	assert.equal(battCharging.percent, 42);
	assert.equal(battCharging.charging, true);
});

test("readRecentDownloads ignores hidden/partial files and getWorldLiveSnapshot aggregates live sensor projections", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-macos-sensors-test-"));
	const downloadsDir = join(isolated, "Downloads");
	const dataDir = join(isolated, "data");
	const homeDir = join(isolated, "home");
	const previousHome = process.env.HOME;
	process.env.AETHER_DIR = dataDir;
	process.env.HOME = homeDir;
	try {
		await Promise.all([mkdir(downloadsDir, { recursive: true }), mkdir(dataDir, { recursive: true }), mkdir(homeDir, { recursive: true })]);
		await writeFile(join(downloadsDir, ".DS_Store"), "hidden");
		await writeFile(join(downloadsDir, "partial.crdownload"), "partial");
		await writeFile(join(downloadsDir, "report.pdf"), "hello world");
		const sensors = await import("../dist/macos-sensors.js");
		const files = await sensors.readRecentDownloads(5, downloadsDir);
		assert.equal(files.length, 1);
		assert.equal(files[0].name, "report.pdf");
		assert.equal(files[0].sizeBytes, 11);

		const [{ initializeNodeDatabase }, world, worldSensors] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/world-model-ops.js"),
			import("../dist/world-sensors.js"),
		]);
		await initializeNodeDatabase();
		await worldSensors.refreshWorldSensorsNow(() => false);
		const snap = world.getWorldLiveSnapshot(10);
		assert.ok(snap.entityCount >= 1);
		assert.ok(snap.memory && snap.memory.totalBytes > 0);
		assert.ok(snap.disk && snap.disk.totalGb > 0);
		assert.ok(Array.isArray(snap.recentObservations) && snap.recentObservations.length >= 1);
	} finally {
		delete process.env.AETHER_DIR;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		await rm(isolated, { recursive: true, force: true });
	}
});
