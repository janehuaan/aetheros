export type SuperagentAdmissionContext = {
	ticketId: string;
	assignmentId: string;
	threadId: string;
	text: string;
	cwd: string;
	title: string;
	profileId: string;
	route?: { requested: "auto" | "coding" | "review"; reason: string };
	triggerContext?: {
		firingId: string; ruleId: string; sourceEventId: string; ruleRevision?: number;
		action: Record<string, unknown>; sourceTopic: string; sourcePayload: Record<string, unknown>;
		/**
		 * Did the event that fired this rule come from an actor the platform can vouch for?
		 * Rules configured by the local user are verified. A trigger sourced from an external
		 * channel with an unverifiable actor must NOT create a ticket directly — it becomes an
		 * inferred candidate and waits for the three-fact verification.
		 */
		actorVerified?: boolean;
	};
	createdAt: string;
};

export type SuperagentQueuedTicket = {
	ticketId: string;
	assignmentId: string;
	cwd: string;
	threadId: string;
	mandate: string;
	profileId?: string;
};

export type SuperagentInputRecord = {
	id: string;
	ticket_id: string;
	body: string;
	state: string;
	result?: string | null;
	created_at: string;
};

/**
 * A work item that the system suspects is actionable but no user has confirmed.
 *
 * It lives in `work_evaluations` with `state='inferred'`, never in `work_tickets`: only the
 * three-fact verification (actor known to the platform, thread ownership verified, content
 * free of self-asserted instructions) can promote it. This is the anti-injection boundary —
 * text that claims to be a task is data until a verified actor stands behind it.
 */
export type SuperagentInferredCandidate = {
	id: string;
	source: string;
	threadId: string;
	cwd: string;
	title: string;
	text: string;
	profileId: string;
	verification: { actorVerified: boolean; threadOwned: boolean; noSelfAssertedInstructions: boolean };
	createdAt: string;
};

/** Persistence boundary for SuperAgent application services. No SQLite types cross this port. */
export interface SuperagentRepositoryPort {
	listNotifications(after?: number, threadId?: string): Record<string, unknown>[];
	listTickets(state?: string): Record<string, unknown>[];
	getTicket(ticketId: string): { id: string; title: string; profileId: string } | undefined;
	listEvaluations(): Record<string, unknown>[];
	admitTicket(input: SuperagentAdmissionContext): { duplicate: boolean; ticket: { id: string; title: string } };
	listInterruptedTickets(): Array<{ ticketId: string; assignmentId: string }>;
	listQueuedTickets(): SuperagentQueuedTicket[];
	reviewEvaluation(id: string, dismiss?: boolean): boolean;
	/** Record an unconfirmed work candidate; it must pass verification before becoming a ticket. */
	admitCandidate(candidate: SuperagentInferredCandidate): { duplicate: boolean; evaluationId: string };
	/** Promote a verified candidate to a real ticket; fails unless all three facts check out. */
	promoteCandidate(id: string, input: { ticketId: string; assignmentId: string; profileId: string; createdAt: string }): { duplicate: boolean; ticket: { id: string; title: string } };
	acknowledgeNotification(sequence: number, threadId: string): boolean;
	finishTicket(input: { ticketId: string; assignmentId: string; status: "ended" | "failed"; message: string; updatedAt: string; recoverPriorEpoch?: boolean }): void;
	isTicketStopped(ticketId: string): boolean;
	completeInputs(results: Array<{ inputId: string; result: string }>): void;
	updateWorkerProgress(input: { ticketId: string; assignmentId: string; phase: string; message: string; status: "queued" | "running"; updatedAt: string }): void;
	countPendingInputs(ticketId: string): number;
	markQueuedTicketRecovered(ticketId: string, updatedAt: string): void;
	manageInput(input: { ticketId: string; inputId: string; body: string; createdAt: string }): { accepted: true; duplicate: boolean };
	admitFollowUp(input: { ticketId: string; conversationId: string; inputId: string; body: string; createdAt: string }): { duplicate: boolean; input: SuperagentInputRecord };
	markFollowUpDispatched(input: { ticketId: string; inputId: string; queued: boolean; updatedAt: string }): string | null;
	failFollowUp(inputId: string, message: string): void;
	getInput(inputId: string): SuperagentInputRecord | undefined;
	closeTicket(ticketId: string, updatedAt: string): boolean;
	stopTicket(ticketId: string, updatedAt: string): boolean;
}
