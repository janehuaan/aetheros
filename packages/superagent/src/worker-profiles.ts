import { WorkerProfileIdSchema, type WorkerProfileId } from "./contracts.js";

export type WorkerProfile = Readonly<{
	id: WorkerProfileId;
	label: string;
	codingMode: boolean;
	verification: boolean;
	allowExtensions: boolean;
	maxIterations: number;
	maxTotalTokens: number;
	maxTotalToolCalls: number;
	maxDurationMs: number;
	instruction: string;
}>;

const PROFILES: Record<WorkerProfileId, WorkerProfile> = {
	coding: Object.freeze({
		id: "coding", label: "编码实施", codingMode: true, verification: true, allowExtensions: true,
		maxIterations: 10, maxTotalTokens: 120_000, maxTotalToolCalls: 300, maxDurationMs: 30 * 60_000,
		instruction: "Implement the requested change in the isolated Git worktree. Inspect relevant files, make the changes, and report what changed. Do not merge or modify the base checkout.",
	}),
	review: Object.freeze({
		id: "review", label: "只读审查", codingMode: false, verification: false, allowExtensions: false,
		maxIterations: 3, maxTotalTokens: 120_000, maxTotalToolCalls: 200, maxDurationMs: 20 * 60_000,
		instruction: "Review the repository in read-only mode. Identify concrete defects, risks, and missing tests. Do not edit files, run commands, or claim that changes were made.",
	}),
};

export type WorkerProfileIdentity = Readonly<Pick<WorkerProfile, "label" | "instruction">>;
let identityOverrides: Partial<Record<WorkerProfileId, WorkerProfileIdentity>> = {};

/** Configure names and role prompts only. Runtime mode, capabilities and hard
 * budgets are deliberately immutable and remain owned by the host. */
export function configureWorkerProfileIdentity(overrides: Partial<Record<WorkerProfileId, WorkerProfileIdentity>>): void {
	const next: Partial<Record<WorkerProfileId, WorkerProfileIdentity>> = {};
	for (const id of WorkerProfileIdSchema.options) {
		const value = overrides[id];
		if (!value) continue;
		const label = value.label.trim();
		const instruction = value.instruction.trim();
		if (!label || label.length > 80 || !instruction || instruction.length > 4_000) throw new Error(`Invalid ${id} worker profile identity`);
		next[id] = Object.freeze({ label, instruction });
	}
	identityOverrides = next;
}

/** Resolve a host-independent Worker Profile; execution remains on the official Pi runtime. */
export function getWorkerProfile(id: unknown): WorkerProfile {
	const profile = PROFILES[WorkerProfileIdSchema.parse(id)];
	return identityOverrides[profile.id] ? Object.freeze({ ...profile, ...identityOverrides[profile.id] }) : profile;
}

/** Clamp an optional requested replanning budget to the selected Worker Profile's hard cap. */
export function resolveWorkerIterationLimit(requested: unknown, profile: WorkerProfile): number {
	if (typeof requested !== "number" || !Number.isFinite(requested)) return profile.maxIterations;
	return Math.max(1, Math.min(profile.maxIterations, Math.trunc(requested)));
}

export function listWorkerProfiles(): WorkerProfile[] {
	return WorkerProfileIdSchema.options.map((id) => getWorkerProfile(id));
}
