import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Regression guard: `promoteSuperagentEvaluation` in the web API must have a real
 * Electron `aether:invoke` handler forwarding to the daemon `appOp`, which in turn
 * calls `superagent_promote_evaluation`. Without the shell route it throws
 * `unsupported desktop channel`.
 */
function readRepoFile(relativeFromTestDir: string): string {
	return readFileSync(new URL(relativeFromTestDir, import.meta.url), "utf8");
}

describe("superagent_promote_evaluation is wired end to end", () => {
	it("web API exposes promoteSuperagentEvaluation on the channel", () => {
		const api = readRepoFile("../web/api.ts");
		expect(api).toContain('call<{ accepted: boolean; ticket: { id: string; title: string }; assignmentId: string }>("superagent_promote_evaluation", { evalId })');
	});

	it("Electron main routes the channel as a pure appOp forward", () => {
		const main = readRepoFile("../electron/main.ts");
		expect(main).toContain('case "superagent_promote_evaluation": return appOp("superagent_promote_evaluation");');
	});

	it("Node daemon serves the app op", () => {
		const daemon = readRepoFile("../../node-daemon/src/index.ts");
		expect(daemon).toContain('case "superagent_promote_evaluation": {');
	});
});
