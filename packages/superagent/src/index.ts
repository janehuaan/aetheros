export { assertWorkTicketTransition, WorkAssignmentStateSchema, WorkTicketAdmissionSchema, WorkTicketSchema, WorkTicketStateSchema, WorkerProfileIdSchema, WorkerRouteDecisionSchema, WorkerRunSnapshotSchema, WorkerRunStateSchema } from "./contracts.js";
export type { WorkTicketContract, WorkTicketState, WorkerProfileId, WorkerRouteDecision, WorkerRunSnapshot } from "./contracts.js";
export { configureWorkerProfileIdentity, getWorkerProfile, listWorkerProfiles, resolveWorkerIterationLimit } from "./worker-profiles.js";
export type { WorkerProfile } from "./worker-profiles.js";
export type { SuperagentAdmissionContext, SuperagentInferredCandidate, SuperagentInputRecord, SuperagentQueuedTicket, SuperagentRepositoryPort } from "./repository-port.js";
export { acknowledgeSuperagentNotification, admitSuperagentCandidate, listSuperagentEvaluations, listSuperagentNotifications, listSuperagentTickets, listSuperagentWorkerRuns, loadSuperagentWorkerRun, promoteSuperagentCandidate, reviewSuperagentEvaluation, saveSuperagentWorkerRun, writeSuperagentWorkerRun, updateWorkTicket } from "./sqlite-repository.js";
export { createSuperagentApplication } from "./application.js";
export type { SuperagentApplicationPorts, SuperagentWorkerSnapshot } from "./application.js";

export type SupervisorLane = "normal" | "human";
export type SupervisorSnapshot = {
	running: { taskId: string; lane: SupervisorLane }[];
	queued: { taskId: string; lane: SupervisorLane }[];
	capacity: { normal: number; human: number };
};

/** Durable work state belongs to the host repository; this package only schedules active slots. */
export function createSuperagentSupervisor(input: {
	normalConcurrency: number;
	humanConcurrency: number;
	run: (taskId: string, lane: SupervisorLane) => Promise<void>;
	onError?: (taskId: string, error: unknown) => void;
}) {
	const capacity = {
		normal: Math.max(1, Math.min(32, Math.trunc(input.normalConcurrency))),
		human: Math.max(0, Math.min(8, Math.trunc(input.humanConcurrency))),
	};
	const queues: Record<SupervisorLane, string[]> = { human: [], normal: [] };
	const running = new Map<string, SupervisorLane>();
	const queued = new Map<string, SupervisorLane>();

	const laneCount = (lane: SupervisorLane) => [...running.values()].filter((item) => item === lane).length;
	const pump = () => {
		for (const lane of ["human", "normal"] as const) {
			while (laneCount(lane) < capacity[lane] && queues[lane].length > 0) {
				const taskId = queues[lane].shift()!;
				queued.delete(taskId);
				running.set(taskId, lane);
				void Promise.resolve().then(() => input.run(taskId, lane)).catch((error) => {
					try { input.onError?.(taskId, error); } catch { /* keep the scheduler live */ }
				}).finally(() => {
					running.delete(taskId);
					pump();
				});
			}
		}
	};

	return {
		enqueue(taskId: string, lane: SupervisorLane = "normal"): boolean {
			if (!taskId || running.has(taskId) || queued.has(taskId)) return false;
			queues[lane].push(taskId);
			queued.set(taskId, lane);
			pump();
			return true;
		},
		cancel(taskId: string): boolean {
			const lane = queued.get(taskId);
			if (!lane) return false;
			queued.delete(taskId);
			queues[lane] = queues[lane].filter((id) => id !== taskId);
			pump();
			return true;
		},
		pump,
		snapshot(): SupervisorSnapshot {
			return {
				running: [...running].map(([taskId, lane]) => ({ taskId, lane })),
				queued: [...queued].map(([taskId, lane]) => ({ taskId, lane })),
				capacity: { ...capacity },
			};
		},
	};
}
export * from "./swarm/index.js";
