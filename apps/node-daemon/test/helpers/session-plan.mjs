import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Seed a valid session plan so fixture models can write without calling update_plan. */
export async function seedSessionPlan(dataDir, sessionId, overrides = {}) {
	await mkdir(join(dataDir, "plans"), { recursive: true });
	await writeFile(join(dataDir, "plans", `${sessionId}.json`), `${JSON.stringify({
		updatedAt: new Date().toISOString(),
		sessionId,
		goal: overrides.goal ?? "Complete the fixture write",
		successCriteria: overrides.successCriteria ?? "The requested fixture file is written",
		todos: overrides.todos ?? [{ content: "Write the fixture file", status: "in_progress", level: 0 }],
	}, null, 2)}\n`);
}
