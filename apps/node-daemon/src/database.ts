import { existsSync, readdirSync, rmSync } from "node:fs";
import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { closeConversationTraceDatabase } from "./conversation-trace-ops.js";

const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_access (
	memory_id TEXT PRIMARY KEY, owner_agent TEXT NOT NULL, visibility TEXT NOT NULL CHECK(visibility IN ('private','shared','restricted'))
);
CREATE TABLE IF NOT EXISTS memory_agent_grants (
	memory_id TEXT NOT NULL REFERENCES memory_access(memory_id) ON DELETE CASCADE, agent_id TEXT NOT NULL,
	PRIMARY KEY(memory_id,agent_id)
);
CREATE TABLE IF NOT EXISTS memory_vectors (
	memory_id TEXT NOT NULL, version TEXT NOT NULL, model TEXT NOT NULL, vector TEXT NOT NULL,
	PRIMARY KEY(memory_id,model)
);
CREATE TABLE IF NOT EXISTS memory_revisions (
	id TEXT PRIMARY KEY, memory_id TEXT NOT NULL, cwd TEXT NOT NULL, scope TEXT NOT NULL,
	key TEXT NOT NULL, value TEXT NOT NULL, body TEXT, recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory ON memory_revisions(memory_id,recorded_at);
CREATE TABLE IF NOT EXISTS calendar_events (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL,
	notes TEXT NOT NULL DEFAULT '', reminder_task_id TEXT
);
`;

const NODE_SCHEMA = MEMORY_SCHEMA + `
CREATE TABLE IF NOT EXISTS tasks (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT,
	schedule TEXT NOT NULL, status TEXT NOT NULL, next_run_at TEXT,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL, model TEXT, steps TEXT
);
CREATE TABLE IF NOT EXISTS task_runs (
	id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
	created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, exit_code INTEGER,
	result TEXT, error TEXT, attempt INTEGER DEFAULT 1,
	total_tokens_used INTEGER NOT NULL DEFAULT 0, total_tool_calls_used INTEGER NOT NULL DEFAULT 0,
	max_total_tokens INTEGER NOT NULL DEFAULT 70000, max_tool_calls INTEGER NOT NULL DEFAULT 60,
	max_duration_ms INTEGER NOT NULL DEFAULT 1800000, limit_reason TEXT, usage_recorded INTEGER NOT NULL DEFAULT 0,
	max_memory_mb INTEGER NOT NULL DEFAULT 2048, peak_rss_bytes INTEGER NOT NULL DEFAULT 0,
	max_cpu_seconds INTEGER NOT NULL DEFAULT 1800, total_cpu_millis_used INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS task_step_runs (
	id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_id TEXT NOT NULL, status TEXT NOT NULL,
	started_at TEXT, finished_at TEXT, exit_code INTEGER, error TEXT,
	FOREIGN KEY (run_id) REFERENCES task_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_task_runs_task_status ON task_runs(task_id, status);
CREATE INDEX IF NOT EXISTS idx_task_step_runs_run ON task_step_runs(run_id);
CREATE TABLE IF NOT EXISTS memory_entries (
	id TEXT PRIMARY KEY, cwd TEXT NOT NULL, scope TEXT NOT NULL, entry_type TEXT NOT NULL,
	key TEXT NOT NULL, value TEXT NOT NULL, body TEXT, created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL, UNIQUE(cwd, scope, entry_type, key)
);
CREATE TABLE IF NOT EXISTS key_values (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cas_blobs (
	hash TEXT PRIMARY KEY, content BLOB NOT NULL, size_bytes INTEGER NOT NULL,
	ref_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS personal_memories (
	id TEXT PRIMARY KEY, category TEXT NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL,
	confidence REAL NOT NULL, importance REAL NOT NULL, access_count INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_accessed_at TEXT, expires_at TEXT,
	tags TEXT NOT NULL DEFAULT '[]', related_entities TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_personal_memories_cat ON personal_memories(category);
CREATE INDEX IF NOT EXISTS idx_personal_memories_imp ON personal_memories(importance DESC);
CREATE TABLE IF NOT EXISTS personal_goals (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL, progress REAL NOT NULL DEFAULT 0.0,
	constraints TEXT NOT NULL DEFAULT '[]', success_criteria TEXT NOT NULL DEFAULT '[]',
	active_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deadline TEXT
);
CREATE INDEX IF NOT EXISTS idx_personal_goals_status ON personal_goals(status);
CREATE TABLE IF NOT EXISTS action_cards (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, action_type TEXT NOT NULL,
	payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_cards_status ON action_cards(status);
CREATE TABLE IF NOT EXISTS action_card_executions (
	card_id TEXT PRIMARY KEY REFERENCES action_cards(id), status TEXT NOT NULL,
	started_at TEXT NOT NULL, finished_at TEXT, result TEXT, error TEXT, tokens_used INTEGER, duration_ms INTEGER
);
CREATE TABLE IF NOT EXISTS security_principals (
	id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('user','agent','system')),
	display_name TEXT,
	owner_id TEXT, created_at TEXT NOT NULL, disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS execution_mandates (
	id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES security_principals(id),
	owner_id TEXT NOT NULL, session_id TEXT, source TEXT NOT NULL, objective_digest TEXT NOT NULL,
	workspace_root TEXT NOT NULL, policy_revision INTEGER NOT NULL DEFAULT 1,
	state TEXT NOT NULL CHECK(state IN ('active','completed','failed','cancelled','expired')),
	issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_execution_mandates_principal ON execution_mandates(principal_id, issued_at DESC);
CREATE TABLE IF NOT EXISTS capability_grants (
	id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES execution_mandates(id) ON DELETE CASCADE,
	principal_id TEXT NOT NULL REFERENCES security_principals(id), capability TEXT NOT NULL,
	scope_path TEXT NOT NULL, constraints_json TEXT NOT NULL DEFAULT '{}', issuer_id TEXT NOT NULL,
	issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_capability_grants_scope ON capability_grants(principal_id, capability, revoked_at, expires_at);
-- A mandate holds one extension.invoke grant per installed extension root, and exactly one
-- grant for every other capability.
CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_grants_single ON capability_grants(mandate_id, capability) WHERE capability <> 'extension.invoke' AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_grants_extension_scope ON capability_grants(mandate_id, capability, scope_path) WHERE capability = 'extension.invoke' AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS action_authorizations (
	id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES execution_mandates(id),
	grant_id TEXT REFERENCES capability_grants(id), capability TEXT NOT NULL, action TEXT NOT NULL,
	resource TEXT NOT NULL, arguments_digest TEXT NOT NULL,
	state TEXT NOT NULL CHECK(state IN ('pending','authorized','approved','denied','succeeded','failed','expired')),
	decision_reason TEXT NOT NULL, policy_revision INTEGER NOT NULL, requested_at TEXT NOT NULL, decided_at TEXT,
	completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_action_authorizations_mandate ON action_authorizations(mandate_id, requested_at DESC);
CREATE TABLE IF NOT EXISTS security_approval_requests (
	id TEXT PRIMARY KEY, action_authorization_id TEXT NOT NULL REFERENCES action_authorizations(id),
	session_id TEXT NOT NULL, tool_name TEXT NOT NULL, prompt_digest TEXT NOT NULL, risk_score REAL NOT NULL,
	state TEXT NOT NULL CHECK(state IN ('pending','approved','denied','expired')),
	requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_approval_state ON security_approval_requests(state, requested_at DESC);
CREATE TABLE IF NOT EXISTS security_audit (
	id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, event_type TEXT NOT NULL,
	resource_id TEXT, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_audit_time ON security_audit(created_at DESC);
CREATE TABLE IF NOT EXISTS world_entities (
	id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, display_name TEXT,
	first_observed_at TEXT NOT NULL, last_observed_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS world_observations (
	id TEXT PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT NOT NULL, entity_id TEXT NOT NULL REFERENCES world_entities(id),
	observation_type TEXT NOT NULL, payload_json TEXT NOT NULL, confidence REAL NOT NULL,
	authorization_scope TEXT NOT NULL, observed_at TEXT NOT NULL, recorded_at TEXT NOT NULL, expires_at TEXT,
	UNIQUE(source, source_ref)
);
CREATE INDEX IF NOT EXISTS idx_world_observations_entity ON world_observations(entity_id, observed_at DESC);
CREATE TABLE IF NOT EXISTS world_attribute_projection (
	entity_id TEXT NOT NULL REFERENCES world_entities(id) ON DELETE CASCADE, attribute TEXT NOT NULL,
	value_json TEXT NOT NULL, observation_id TEXT NOT NULL REFERENCES world_observations(id),
	observed_at TEXT NOT NULL, revision INTEGER NOT NULL,
	PRIMARY KEY(entity_id, attribute)
);
CREATE TABLE IF NOT EXISTS world_relations (
	id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES world_entities(id), predicate TEXT NOT NULL,
	object_id TEXT NOT NULL REFERENCES world_entities(id), observation_id TEXT NOT NULL REFERENCES world_observations(id),
	confidence REAL NOT NULL, observed_at TEXT NOT NULL, assertion TEXT NOT NULL CHECK(assertion IN ('asserted','retracted')),
	UNIQUE(observation_id, subject_id, predicate, object_id)
);
CREATE INDEX IF NOT EXISTS idx_world_relations_subject ON world_relations(subject_id, predicate, observed_at DESC);
CREATE TABLE IF NOT EXISTS world_relation_projection (
	subject_id TEXT NOT NULL REFERENCES world_entities(id), predicate TEXT NOT NULL,
	object_id TEXT NOT NULL REFERENCES world_entities(id), observation_id TEXT NOT NULL REFERENCES world_observations(id),
	confidence REAL NOT NULL, observed_at TEXT NOT NULL, assertion TEXT NOT NULL CHECK(assertion IN ('asserted','retracted')),
	PRIMARY KEY(subject_id, predicate, object_id)
);
CREATE TABLE IF NOT EXISTS world_identity_links (
	id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, source_key TEXT NOT NULL,
	entity_id TEXT NOT NULL REFERENCES world_entities(id), confidence REAL NOT NULL,
	evidence_observation_id TEXT REFERENCES world_observations(id), state TEXT NOT NULL CHECK(state IN ('active','revoked')),
	created_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_world_identity_lookup ON world_identity_links(source_namespace, source_key, state);
CREATE TABLE IF NOT EXISTS runtime_outbox (
	id TEXT PRIMARY KEY, topic TEXT NOT NULL, aggregate_id TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE,
	payload_json TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
	claimed_by TEXT, claim_until TEXT, delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runtime_outbox_ready ON runtime_outbox(delivered_at, claim_until, created_at);
CREATE TABLE IF NOT EXISTS runtime_trigger_rules (
	id TEXT PRIMARY KEY, name TEXT NOT NULL, topic TEXT NOT NULL, match_json TEXT NOT NULL DEFAULT '{}',
	action_json TEXT NOT NULL DEFAULT '{}', debounce_ms INTEGER NOT NULL DEFAULT 1000,
	cooldown_ms INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
	revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_trigger_rules_topic ON runtime_trigger_rules(enabled, topic);
CREATE TABLE IF NOT EXISTS runtime_trigger_state (
	rule_id TEXT PRIMARY KEY REFERENCES runtime_trigger_rules(id) ON DELETE CASCADE,
	pending_event_id TEXT, pending_topic TEXT, pending_payload_json TEXT,
	pending_count INTEGER NOT NULL DEFAULT 0, due_at TEXT, last_fired_at TEXT,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_trigger_due ON runtime_trigger_state(due_at);
CREATE TABLE IF NOT EXISTS runtime_trigger_deliveries (
	event_id TEXT NOT NULL, rule_id TEXT NOT NULL REFERENCES runtime_trigger_rules(id) ON DELETE CASCADE,
	received_at TEXT NOT NULL, PRIMARY KEY(event_id, rule_id)
);
CREATE TABLE IF NOT EXISTS crew_threads (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, chief_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_members (
	thread_id TEXT NOT NULL, session_id TEXT NOT NULL, label TEXT NOT NULL,
	model TEXT NOT NULL DEFAULT '', joined_at TEXT NOT NULL, PRIMARY KEY(thread_id, session_id)
);
CREATE TABLE IF NOT EXISTS crew_messages (
	id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, sender TEXT NOT NULL,
	kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_messages_thread ON crew_messages(thread_id, created_at);
CREATE TABLE IF NOT EXISTS work_triggers (
	id TEXT PRIMARY KEY, source TEXT NOT NULL, thread_id TEXT NOT NULL, actor TEXT NOT NULL,
	payload TEXT NOT NULL, admission TEXT NOT NULL, received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_triggers_thread ON work_triggers(source, thread_id, received_at);
CREATE TABLE IF NOT EXISTS work_tickets (
	id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL UNIQUE REFERENCES work_triggers(id),
	source TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL, mandate_json TEXT NOT NULL,
	state TEXT NOT NULL, assignment_state TEXT NOT NULL, cwd TEXT, session_id TEXT,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_tickets_state ON work_tickets(state, updated_at);
CREATE TABLE IF NOT EXISTS work_assignments (
	id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES work_tickets(id), executor TEXT NOT NULL,
	session_id TEXT NOT NULL, cwd TEXT NOT NULL, state TEXT NOT NULL, report TEXT,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_assignments_ticket ON work_assignments(ticket_id, created_at);
CREATE TABLE IF NOT EXISTS work_inputs (
	id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES work_tickets(id), body TEXT NOT NULL,
	state TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_inputs_pending ON work_inputs(state, created_at);
CREATE TABLE IF NOT EXISTS work_threads (source TEXT NOT NULL, thread_id TEXT NOT NULL, PRIMARY KEY(source, thread_id));
CREATE TABLE IF NOT EXISTS work_subscriptions (
	source TEXT NOT NULL, thread_id TEXT NOT NULL, ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
	context_only INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source, thread_id, ticket_id)
);
CREATE TABLE IF NOT EXISTS work_effects (
	id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL,
	payload TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'pending', generation INTEGER NOT NULL DEFAULT 1,
	attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, UNIQUE(kind, target)
);
CREATE INDEX IF NOT EXISTS idx_work_effects_due ON work_effects(state, kind, due_at, id);
CREATE TABLE IF NOT EXISTS work_outbox (
	sequence INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL,
	ticket_id TEXT REFERENCES work_tickets(id), payload TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_work_outbox_thread ON work_outbox(thread_id, sequence);
CREATE TABLE IF NOT EXISTS work_evaluations (
	id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL UNIQUE REFERENCES work_triggers(id),
	source TEXT NOT NULL, thread_id TEXT NOT NULL, policy_json TEXT NOT NULL,
	policy_revision INTEGER NOT NULL, cwd TEXT NOT NULL, explicit INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending', generation INTEGER NOT NULL DEFAULT 1, result TEXT
);
CREATE TABLE IF NOT EXISTS work_input_origins (
	input_id TEXT PRIMARY KEY REFERENCES work_inputs(id), trigger_id TEXT NOT NULL REFERENCES work_triggers(id)
);
CREATE INDEX IF NOT EXISTS idx_work_input_origin ON work_input_origins(trigger_id);
CREATE TABLE IF NOT EXISTS work_context (
	ticket_id TEXT NOT NULL REFERENCES work_tickets(id), origin_id TEXT NOT NULL,
	kind TEXT NOT NULL, body TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(ticket_id, origin_id)
);
CREATE TABLE IF NOT EXISTS work_ticket_origins (
	ticket_id TEXT PRIMARY KEY REFERENCES work_tickets(id), repository TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_reports (
	assignment_id TEXT PRIMARY KEY REFERENCES work_assignments(id), ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
	state TEXT NOT NULL, summary TEXT NOT NULL, question TEXT, payload TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_policy_versions (revision INTEGER PRIMARY KEY, config TEXT NOT NULL, saved_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS work_eval_intent AFTER INSERT ON work_evaluations BEGIN
	INSERT OR IGNORE INTO work_effects(kind, target) VALUES('eval', NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS work_input_handback AFTER UPDATE OF state ON work_inputs
WHEN NEW.state = 'handed_back' BEGIN
	INSERT OR IGNORE INTO work_evaluations(id, trigger_id, source, thread_id, policy_json, policy_revision, cwd, explicit)
	SELECT 'eval:' || t.id, t.id, t.source, t.thread_id, json_extract(t.admission, '$.policy'),
		COALESCE(json_extract(t.admission, '$.policyRevision'), 0), json_extract(t.admission, '$.cwd'),
		json_extract(t.admission, '$.admission.kind') = 'explicit'
	FROM work_triggers t JOIN work_input_origins o ON o.trigger_id = t.id AND o.input_id = NEW.id
	WHERE json_valid(t.admission) AND json_extract(t.admission, '$.policy') IS NOT NULL
		AND json_extract(t.admission, '$.cwd') IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM work_input_origins owners JOIN work_inputs i ON i.id = owners.input_id
			WHERE owners.trigger_id = t.id AND i.state != 'handed_back');
END;
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, declaration: string): void {
	const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
	if (!columns.some((item) => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
}

type NodeMigration = { version: number; name: string; apply(db: DatabaseSync): void };

/** Version 1 adopts the existing daemon schema as a repeatable, legacy-safe baseline. */
const NODE_MIGRATIONS: NodeMigration[] = [{
	version: 1,
	name: "node-daemon-baseline",
	apply(db) {
		db.exec(NODE_SCHEMA);
		ensureColumn(db, "tasks", "model", "TEXT");
		ensureColumn(db, "tasks", "steps", "TEXT");
		ensureColumn(db, "crew_members", "model", "TEXT NOT NULL DEFAULT ''");
	},
}, {
	version: 2,
	name: "core-revision-epoch",
	apply(db) {
		for (const table of ["tasks", "task_runs", "task_step_runs", "work_tickets", "work_assignments", "work_inputs", "execution_mandates", "capability_grants", "action_authorizations", "runtime_outbox"]) {
			ensureColumn(db, table, "revision", "INTEGER NOT NULL DEFAULT 1");
			ensureColumn(db, table, "epoch", "INTEGER NOT NULL DEFAULT 1");
		}
		db.exec(`CREATE TABLE IF NOT EXISTS runtime_metadata (
			key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
		)`);
		db.prepare("INSERT OR IGNORE INTO runtime_metadata(key,value,updated_at) VALUES('daemon_epoch','0',?)").run(new Date().toISOString());
	},
}, {
	version: 3,
	name: "runtime-inbox",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS runtime_inbox (
			event_id TEXT PRIMARY KEY, source TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
			payload_json TEXT NOT NULL, received_at TEXT NOT NULL, processed_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_runtime_inbox_pending ON runtime_inbox(processed_at, received_at);
		`);
	},
}, {
	version: 4,
	name: "superagent-worker-runs",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS superagent_worker_runs (
			task_id TEXT PRIMARY KEY, status TEXT NOT NULL, snapshot_json TEXT NOT NULL,
			revision INTEGER NOT NULL DEFAULT 1, epoch INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_superagent_worker_runs_status ON superagent_worker_runs(status, updated_at);
		`);
	},
}, {
	version: 5,
	name: "superagent-worker-profiles",
	apply(db) {
		ensureColumn(db, "work_assignments", "profile_id", "TEXT NOT NULL DEFAULT 'coding'");
	},
}, {
	version: 6,
	name: "security-mandate-grant-inheritance",
	apply(db) {
		ensureColumn(db, "execution_mandates", "parent_mandate_id", "TEXT REFERENCES execution_mandates(id)");
		ensureColumn(db, "capability_grants", "inherited_from_grant_id", "TEXT REFERENCES capability_grants(id)");
		db.exec("CREATE INDEX IF NOT EXISTS idx_execution_mandates_parent ON execution_mandates(parent_mandate_id)");
		db.exec("CREATE INDEX IF NOT EXISTS idx_capability_grants_inherited ON capability_grants(inherited_from_grant_id)");
	},
}, {
	version: 7,
	name: "runtime-inbox-results",
	apply(db) {
		ensureColumn(db, "runtime_inbox", "result_json", "TEXT");
	},
}, {
	version: 8,
	name: "ticket-task-runtime-link",
	apply(db) {
		ensureColumn(db, "work_assignments", "task_run_id", "TEXT REFERENCES task_runs(id)");
		ensureColumn(db, "work_assignments", "task_id", "TEXT REFERENCES tasks(id)");
		db.exec("CREATE INDEX IF NOT EXISTS idx_work_assignments_task_run ON work_assignments(task_run_id)");
	},
}, {
	version: 9,
	name: "world-model-retention-policies",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS world_retention_policies (
			entity_type TEXT NOT NULL, authorization_scope TEXT NOT NULL,
			retention_ms INTEGER NOT NULL CHECK(retention_ms >= 0),
			updated_at TEXT NOT NULL,
			PRIMARY KEY(entity_type, authorization_scope)
		)`);
		const now = new Date().toISOString();
		const defaultRetentionMs = 90 * 24 * 60 * 60 * 1000;
		db.prepare("INSERT OR IGNORE INTO world_retention_policies(entity_type,authorization_scope,retention_ms,updated_at) VALUES('*','*',?,?)")
			.run(defaultRetentionMs, now);
		// Apply the default to legacy observations that predate explicit retention.
		const existing = db.prepare("SELECT id,observed_at AS observedAt FROM world_observations WHERE expires_at IS NULL")
			.all() as Array<{ id: string; observedAt: string }>;
		const expire = db.prepare("UPDATE world_observations SET expires_at=? WHERE id=? AND expires_at IS NULL");
		for (const observation of existing) {
			const observedAt = Date.parse(observation.observedAt);
			if (Number.isFinite(observedAt)) expire.run(new Date(observedAt + defaultRetentionMs).toISOString(), observation.id);
		}
	},
}, {
	version: 10,
	name: "task-step-checkpoint-resume",
	apply(db) {
		ensureColumn(db, "task_runs", "resume_from_run_id", "TEXT REFERENCES task_runs(id)");
		ensureColumn(db, "task_step_runs", "result_json", "TEXT");
		db.exec("CREATE INDEX IF NOT EXISTS idx_task_runs_resume_from ON task_runs(resume_from_run_id)");
	},
}, {
	version: 11,
	name: "conversation-submission-idempotency",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS conversation_submissions (
			session_id TEXT NOT NULL, submission_id TEXT NOT NULL, payload_digest TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status IN ('admitted','running','succeeded','failed','cancelled','interrupted')),
			accepted_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT,
			PRIMARY KEY(session_id, submission_id)
		);
		CREATE INDEX IF NOT EXISTS idx_conversation_submissions_session ON conversation_submissions(session_id, updated_at DESC);
		`);
	},
}, {
	version: 12,
	name: "gateway-execution-results",
	apply(db) {
		db.exec(`CREATE TABLE gateway_executions (
			id TEXT PRIMARY KEY, payload_digest TEXT NOT NULL, session_id TEXT,
			mandate_id TEXT REFERENCES execution_mandates(id),
			status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','interrupted')),
			result_json TEXT, epoch INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE INDEX idx_gateway_executions_session ON gateway_executions(session_id, created_at DESC);`);
	},
}, {
	version: 13,
	name: "remembered-tool-approvals",
	apply(db) {
		db.exec(`CREATE TABLE remembered_tool_approvals (
			id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES security_principals(id),
			workspace_root TEXT NOT NULL, capability TEXT NOT NULL, action TEXT NOT NULL,
			resource_scope TEXT NOT NULL, tool_name TEXT NOT NULL, created_at TEXT NOT NULL,
			UNIQUE(owner_id,workspace_root,capability,action,resource_scope)
		);`);
	},
}, {
	version: 14,
	name: "memory-governance-vectors-and-calendar",
	apply(db) { db.exec(MEMORY_SCHEMA); },
}, {
	version: 15,
	name: "task-goal-association",
	apply(db) {
		ensureColumn(db, "tasks", "goal_id", "TEXT REFERENCES personal_goals(id) ON DELETE SET NULL");
		db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(goal_id)");
	},
}, {
	version: 16,
	name: "memory-attribution-and-evidence",
	apply(db) {
		for (const table of ["memory_entries", "personal_memories", "memory_revisions"]) {
			ensureColumn(db, table, "revision_number", "INTEGER NOT NULL DEFAULT 1");
			ensureColumn(db, table, "attribution_type", "TEXT NOT NULL DEFAULT 'legacy' CHECK(attribution_type IN ('legacy','manual_edit','preference_change','requirement_change','bug_or_error','rollback'))");
			ensureColumn(db, table, "attribution_scope", "TEXT NOT NULL DEFAULT 'project' CHECK(attribution_scope IN ('global','project','session'))");
			ensureColumn(db, table, "attribution_scope_id", "TEXT");
			ensureColumn(db, table, "evidence_json", "TEXT NOT NULL DEFAULT '[]'");
		}
		ensureColumn(db, "memory_revisions", "confidence", "REAL");
	},
}, {
	version: 17,
	name: "task-run-resource-budgets",
	apply(db) {
		ensureColumn(db, "task_runs", "total_tokens_used", "INTEGER NOT NULL DEFAULT 0");
		ensureColumn(db, "task_runs", "total_tool_calls_used", "INTEGER NOT NULL DEFAULT 0");
		ensureColumn(db, "task_runs", "max_total_tokens", "INTEGER NOT NULL DEFAULT 70000");
		ensureColumn(db, "task_runs", "max_tool_calls", "INTEGER NOT NULL DEFAULT 60");
		ensureColumn(db, "task_runs", "max_duration_ms", "INTEGER NOT NULL DEFAULT 1800000");
		ensureColumn(db, "task_runs", "limit_reason", "TEXT");
		ensureColumn(db, "task_runs", "usage_recorded", "INTEGER NOT NULL DEFAULT 0");
	},
}, {
	version: 18,
	name: "task-run-memory-budgets",
	apply(db) {
		ensureColumn(db, "task_runs", "max_memory_mb", "INTEGER NOT NULL DEFAULT 2048");
		ensureColumn(db, "task_runs", "peak_rss_bytes", "INTEGER NOT NULL DEFAULT 0");
	},
}, {
	version: 19,
	name: "task-run-cpu-budgets",
	apply(db) {
		ensureColumn(db, "task_runs", "max_cpu_seconds", "INTEGER NOT NULL DEFAULT 1800");
		ensureColumn(db, "task_runs", "total_cpu_millis_used", "INTEGER NOT NULL DEFAULT 0");
	},
}, {
	version: 20,
	name: "named-worker-profile-principals",
	apply(db) {
		ensureColumn(db, "security_principals", "display_name", "TEXT");
		db.prepare("UPDATE security_principals SET display_name='Pi Worker' WHERE id='pi-worker' AND display_name IS NULL").run();
	},
}, {
	version: 21,
	name: "task-run-event-trace",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS task_run_events (
			id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
			step_run_id TEXT REFERENCES task_step_runs(id) ON DELETE SET NULL,
			sequence INTEGER NOT NULL, event_type TEXT NOT NULL, summary TEXT NOT NULL,
			details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
			UNIQUE(run_id, sequence)
		);
		CREATE INDEX IF NOT EXISTS idx_task_run_events_run_sequence ON task_run_events(run_id, sequence);
		`);
	},
}, {
	version: 22,
	name: "conversation-event-trace",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS conversation_trace_events (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL,
			event_type TEXT NOT NULL, summary TEXT NOT NULL,
			details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
			UNIQUE(session_id, sequence)
		);
		CREATE INDEX IF NOT EXISTS idx_conversation_trace_session_sequence ON conversation_trace_events(session_id, sequence);
		CREATE INDEX IF NOT EXISTS idx_conversation_trace_created ON conversation_trace_events(created_at);
		`);
	},
}, {
	version: 23,
	name: "mem-engine-graph-and-evolution",
	apply(db) {
		db.exec(`CREATE TABLE IF NOT EXISTS memory_entities (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			normalized_name TEXT NOT NULL UNIQUE,
			entity_type TEXT NOT NULL DEFAULT 'concept',
			summary TEXT,
			mention_count INTEGER NOT NULL DEFAULT 1,
			first_seen_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_memory_entities_type ON memory_entities(entity_type, last_seen_at DESC);
		CREATE TABLE IF NOT EXISTS memory_edges (
			id TEXT PRIMARY KEY,
			source_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
			relation TEXT NOT NULL,
			target_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
			memory_id TEXT,
			confidence REAL NOT NULL DEFAULT 0.85,
			valid_from TEXT NOT NULL,
			valid_to TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_memory_edges_source ON memory_edges(source_entity_id, valid_to);
		CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges(target_entity_id, valid_to);
		CREATE INDEX IF NOT EXISTS idx_memory_edges_memory ON memory_edges(memory_id);
		CREATE TABLE IF NOT EXISTS memory_evolution_log (
			id TEXT PRIMARY KEY,
			session_id TEXT,
			action TEXT NOT NULL CHECK(action IN ('add','update','delete','merge','graph','decay')),
			memory_id TEXT,
			summary TEXT NOT NULL,
			details_json TEXT NOT NULL DEFAULT '{}',
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_memory_evolution_created ON memory_evolution_log(created_at DESC);
		`);
	},
}, {
	version: 24,
	name: "extension-grant-per-scope",
	apply(db) {
		// Older databases carry a table-level UNIQUE(mandate_id, capability), which SQLite
		// cannot drop in place. Rebuild the table once so a mandate that loads several
		// extension roots can hold one extension.invoke grant per root.
		const current = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='capability_grants'").get() as { sql?: string } | undefined;
		if (current?.sql?.includes("UNIQUE(mandate_id, capability)")) {
			db.exec(`CREATE TABLE capability_grants_rebuild (
				id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES execution_mandates(id) ON DELETE CASCADE,
				principal_id TEXT NOT NULL REFERENCES security_principals(id), capability TEXT NOT NULL,
				scope_path TEXT NOT NULL, constraints_json TEXT NOT NULL DEFAULT '{}', issuer_id TEXT NOT NULL,
				issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT,
				revision INTEGER NOT NULL DEFAULT 1, epoch INTEGER NOT NULL DEFAULT 1,
				inherited_from_grant_id TEXT REFERENCES capability_grants(id)
			);
			INSERT INTO capability_grants_rebuild(id,mandate_id,principal_id,capability,scope_path,constraints_json,issuer_id,issued_at,expires_at,revoked_at,revoke_reason,revision,epoch,inherited_from_grant_id)
				SELECT id,mandate_id,principal_id,capability,scope_path,constraints_json,issuer_id,issued_at,expires_at,revoked_at,revoke_reason,revision,epoch,inherited_from_grant_id FROM capability_grants;
			DROP TABLE capability_grants;
			ALTER TABLE capability_grants_rebuild RENAME TO capability_grants;
			`);
		}
		db.exec(`CREATE INDEX IF NOT EXISTS idx_capability_grants_scope ON capability_grants(principal_id, capability, revoked_at, expires_at);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_grants_single ON capability_grants(mandate_id, capability) WHERE capability <> 'extension.invoke' AND revoked_at IS NULL;
			CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_grants_extension_scope ON capability_grants(mandate_id, capability, scope_path) WHERE capability = 'extension.invoke' AND revoked_at IS NULL;
			CREATE INDEX IF NOT EXISTS idx_capability_grants_inherited ON capability_grants(inherited_from_grant_id);
			`);
	},
}, {
	version: 25,
	name: "memory-schema-v2",
	apply(db) {
		ensureColumn(db, "memory_entries", "importance", "REAL NOT NULL DEFAULT 0.5");
		ensureColumn(db, "memory_entries", "confidence", "REAL NOT NULL DEFAULT 0.5");
		ensureColumn(db, "memory_entries", "access_count", "INTEGER NOT NULL DEFAULT 0");
		ensureColumn(db, "memory_entries", "last_accessed_at", "TEXT");
		ensureColumn(db, "memory_entries", "expires_at", "TEXT");
		ensureColumn(db, "memory_entries", "superseded_by", "TEXT");
		ensureColumn(db, "personal_memories", "superseded_by", "TEXT");
		db.exec(`CREATE TABLE IF NOT EXISTS summary_vectors (
			path TEXT PRIMARY KEY, version TEXT NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL
		);
		CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(memory_id UNINDEXED, kind UNINDEXED, content, tokenize='unicode61');
		CREATE TRIGGER IF NOT EXISTS memory_fts_entries_ai AFTER INSERT ON memory_entries BEGIN
			INSERT INTO memory_fts(memory_id, kind, content)
			VALUES (NEW.id, 'entry', COALESCE(NEW.key, '') || ' ' || NEW.value || ' ' || COALESCE(NEW.body, ''));
		END;
		CREATE TRIGGER IF NOT EXISTS memory_fts_entries_au AFTER UPDATE OF key, value, body ON memory_entries BEGIN
			DELETE FROM memory_fts WHERE memory_id = OLD.id AND kind = 'entry';
			INSERT INTO memory_fts(memory_id, kind, content)
			VALUES (NEW.id, 'entry', COALESCE(NEW.key, '') || ' ' || NEW.value || ' ' || COALESCE(NEW.body, ''));
		END;
		CREATE TRIGGER IF NOT EXISTS memory_fts_entries_ad AFTER DELETE ON memory_entries BEGIN
			DELETE FROM memory_fts WHERE memory_id = OLD.id AND kind = 'entry';
		END;
		CREATE TRIGGER IF NOT EXISTS memory_fts_personal_ai AFTER INSERT ON personal_memories BEGIN
			INSERT INTO memory_fts(memory_id, kind, content) VALUES (NEW.id, 'personal', NEW.content);
		END;
		CREATE TRIGGER IF NOT EXISTS memory_fts_personal_au AFTER UPDATE OF content ON personal_memories BEGIN
			DELETE FROM memory_fts WHERE memory_id = OLD.id AND kind = 'personal';
			INSERT INTO memory_fts(memory_id, kind, content) VALUES (NEW.id, 'personal', NEW.content);
		END;
		CREATE TRIGGER IF NOT EXISTS memory_fts_personal_ad AFTER DELETE ON personal_memories BEGIN
			DELETE FROM memory_fts WHERE memory_id = OLD.id AND kind = 'personal';
		END;
		`);
		db.exec(`INSERT INTO memory_fts(memory_id, kind, content)
			SELECT id, 'entry', COALESCE(key, '') || ' ' || value || ' ' || COALESCE(body, '') FROM memory_entries;
		INSERT INTO memory_fts(memory_id, kind, content)
			SELECT id, 'personal', content FROM personal_memories;
		`);
		db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_entries_expires ON memory_entries(expires_at);
		CREATE INDEX IF NOT EXISTS idx_memory_entries_last_accessed ON memory_entries(last_accessed_at);
		CREATE INDEX IF NOT EXISTS idx_personal_memories_expires ON personal_memories(expires_at);
		CREATE INDEX IF NOT EXISTS idx_personal_memories_last_accessed ON personal_memories(last_accessed_at);
		`);
	},
}, {
	version: 26,
	name: "file_approval_content_snapshot",
	apply(db) {
		ensureColumn(db, "action_authorizations", "target_content_hash", "TEXT");
		ensureColumn(db, "action_authorizations", "snapshot_path", "TEXT");
	},
}, {
	version: 27,
	name: "approval_consumption_and_remember_ttl",
	apply(db) {
		ensureColumn(db, "action_authorizations", "consumed_at", "TEXT");
		ensureColumn(db, "remembered_tool_approvals", "expires_at", "TEXT");
	},
}, {
	version: 28,
	name: "durable_approval_inbox",
	apply(db) {
		// Human decisions outlive the turn that asked for them: the card must be
		// renderable after a UI reconnect or a daemon restart, and an approved
		// decision must be consumable once by the resumed turn.
		ensureColumn(db, "security_approval_requests", "prompt", "TEXT");
		ensureColumn(db, "security_approval_requests", "arguments_json", "TEXT");
		ensureColumn(db, "security_approval_requests", "reasons_json", "TEXT");
		ensureColumn(db, "security_approval_requests", "resume_payload_json", "TEXT");
		db.exec("CREATE INDEX IF NOT EXISTS idx_security_approval_session ON security_approval_requests(session_id, state, requested_at DESC)");
	},
}, {
	version: 29,
	name: "approval_resume_reusable",
	apply(db) {
		// Only an approval decided after its waiting turn was gone may be reused by a
		// resumed turn; a normal in-turn approval stays single-use for that exact call.
		ensureColumn(db, "security_approval_requests", "resume_reusable", "INTEGER NOT NULL DEFAULT 0");
	},
}];

/** Create the legacy-compatible SQLite schema before daemon workers touch storage. */
export async function initializeNodeDatabase(): Promise<void> {
	// Migrations may replace the file (or a test may recreate the directory); never keep writing
	// through a connection that points at the previous inode.
	closeConversationTraceDatabase();
	assertNodeWritesEnabled();
	const dataDirectory = dirname(databasePath);
	await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
	// Existing installs may predate the private mode; the database holds conversations and memory.
	await chmod(dataDirectory, 0o700).catch(() => undefined);
	const db = new DatabaseSync(databasePath);
	await chmod(databasePath, 0o600).catch(() => undefined);
	try {
		db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
		// A migration may rebuild a table that other tables reference, so enforcement stays off
		// for the whole run: PRAGMA foreign_keys is a no-op inside a transaction. The pragma
		// comes back on after the commit, and foreign_key_check guards the migration itself.
		db.exec("PRAGMA foreign_keys = OFF;");
		db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
			version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
		)`);
		db.exec("BEGIN IMMEDIATE");
		try {
			const current = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
			const recorded = Number((db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as { version?: number } | undefined)?.version ?? 0);
			const latestSupported = NODE_MIGRATIONS.at(-1)?.version ?? 0;
			if (current > latestSupported || recorded > latestSupported) throw new Error(`Database schema version ${Math.max(current, recorded)} is newer than this daemon supports (${latestSupported})`);
			if (current !== recorded) throw new Error(`Database schema version metadata is inconsistent (PRAGMA=${current}, migrations=${recorded})`);
			let appliedVersion = current;
			for (const migration of NODE_MIGRATIONS) {
				if (migration.version <= appliedVersion) continue;
				if (migration.version !== appliedVersion + 1) throw new Error(`Missing Node database migration ${appliedVersion + 1}`);
				migration.apply(db);
				db.prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)").run(migration.version, migration.name, new Date().toISOString());
				db.exec(`PRAGMA user_version = ${migration.version}`);
				appliedVersion = migration.version;
			}
			db.prepare("UPDATE runtime_metadata SET value=CAST(value AS INTEGER)+1,updated_at=? WHERE key='daemon_epoch'").run(new Date().toISOString());
			const violations = db.prepare("PRAGMA foreign_key_check").all();
			if (violations.length > 0) throw new Error(`Migration left ${violations.length} foreign key violation(s)`);
			db.exec("COMMIT");
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally {
		try { db.exec("PRAGMA foreign_keys = ON;"); } catch { /* the connection may already be broken */ }
		db.close();
	}
}

/** Read the process incarnation assigned during database startup. */
export function getDaemonEpoch(): number {
	const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
	try {
		const row = db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined;
		const epoch = Number(row?.value);
		if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Daemon epoch is missing or invalid; initialize the Node database first");
		return epoch;
	} finally { db.close(); }
}

export interface MaintenancePruneReport {
	securityAudit: number;
	deliveredOutbox: number;
	conversationTraces: number;
	approvalRequests: number;
	actionAuthorizations: number;
	approvalSnapshots: number;
	worldObservations: number;
	memoryEvolutionLog: number;
	totalDeleted: number;
	vacuumed: boolean;
}

/**
 * Remove rollback mirrors whose authorization row no longer exists. Snapshot
 * retention follows the authorization itself, so the directories cannot grow
 * forever or outlive the audit record that explains them.
 */
function pruneApprovalSnapshots(liveAuthorizationIds: ReadonlySet<string>): number {
	const root = join(dataDir, "file-snapshots");
	if (!existsSync(root)) return 0;
	let removed = 0;
	for (const entry of readdirSync(root)) {
		if (liveAuthorizationIds.has(entry)) continue;
		try { rmSync(join(root, entry), { recursive: true, force: true }); removed += 1; }
		catch { /* a mirror locked by another writer is retried on the next maintenance pass */ }
	}
	return removed;
}

/**
 * Bounded retention for append-heavy audit, trace, and already-delivered outbox tables.
 * Never deletes undelivered outbox entries, pending approvals, or authorizations tied to active mandates.
 */
export function pruneMaintenanceTables(options: {
	nowMs?: number;
	auditRetentionDays?: number;
	auditMaxRows?: number;
	outboxDeliveredRetentionDays?: number;
	outboxDeliveredMaxRows?: number;
	traceRetentionDays?: number;
	traceMaxRows?: number;
	authorizationRetentionDays?: number;
	authorizationMaxRows?: number;
	evolutionMaxRows?: number;
} = {}): MaintenancePruneReport {
	assertNodeWritesEnabled();
	const nowMs = options.nowMs ?? Date.now();
	const isoAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();
	const auditCutoff = isoAgo(options.auditRetentionDays ?? 14);
	const auditMax = Math.max(100, options.auditMaxRows ?? 5_000);
	const outboxCutoff = isoAgo(options.outboxDeliveredRetentionDays ?? 7);
	const outboxMax = Math.max(100, options.outboxDeliveredMaxRows ?? 1_000);
	const traceCutoff = isoAgo(options.traceRetentionDays ?? 14);
	const traceMax = Math.max(100, options.traceMaxRows ?? 5_000);
	const authCutoff = isoAgo(options.authorizationRetentionDays ?? 30);
	const authMax = Math.max(100, options.authorizationMaxRows ?? 5_000);
	const evolutionMax = Math.max(100, options.evolutionMaxRows ?? 1_000);

	const db = new DatabaseSync(databasePath, { timeout: 5000 });
	try {
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
		db.exec("BEGIN IMMEDIATE");
		let securityAudit = 0;
		let deliveredOutbox = 0;
		let conversationTraces = 0;
		let approvalRequests = 0;
		let actionAuthorizations = 0;
		let memoryEvolutionLog = 0;
		let worldObservations = 0;
		try {
			securityAudit = Number(
				db.prepare(`
					DELETE FROM security_audit
					WHERE created_at < ?
					   OR id NOT IN (SELECT id FROM security_audit ORDER BY created_at DESC LIMIT ?)
				`).run(auditCutoff, auditMax).changes ?? 0,
			);

			deliveredOutbox = Number(
				db.prepare(`
					DELETE FROM runtime_outbox
					WHERE delivered_at IS NOT NULL
					  AND (
						delivered_at < ?
						OR id NOT IN (
							SELECT id FROM runtime_outbox
							WHERE delivered_at IS NOT NULL
							ORDER BY delivered_at DESC
							LIMIT ?
						)
					  )
				`).run(outboxCutoff, outboxMax).changes ?? 0,
			);

			conversationTraces = Number(
				db.prepare(`
					DELETE FROM conversation_trace_events
					WHERE created_at < ?
					   OR id NOT IN (SELECT id FROM conversation_trace_events ORDER BY created_at DESC LIMIT ?)
				`).run(traceCutoff, traceMax).changes ?? 0,
			);

			// Delete expired/terminal approval requests before their parent action_authorizations (FK order).
			approvalRequests = Number(
				db.prepare(`
					DELETE FROM security_approval_requests
					WHERE state != 'pending'
					  AND action_authorization_id IN (
						SELECT a.id FROM action_authorizations a
						LEFT JOIN execution_mandates m ON m.id = a.mandate_id
						WHERE a.state != 'pending'
						  AND (m.state IS NULL OR m.state != 'active')
						  AND (
							a.requested_at < ?
							OR a.id NOT IN (SELECT id FROM action_authorizations ORDER BY requested_at DESC LIMIT ?)
						  )
					  )
				`).run(authCutoff, authMax).changes ?? 0,
			);

			actionAuthorizations = Number(
				db.prepare(`
					DELETE FROM action_authorizations
					WHERE state != 'pending'
					  AND mandate_id IN (SELECT id FROM execution_mandates WHERE state != 'active')
					  AND id NOT IN (SELECT action_authorization_id FROM security_approval_requests)
					  AND (
						requested_at < ?
						OR id NOT IN (SELECT id FROM action_authorizations ORDER BY requested_at DESC LIMIT ?)
					  )
				`).run(authCutoff, authMax).changes ?? 0,
			);

			memoryEvolutionLog = Number(
				db.prepare(`
					DELETE FROM memory_evolution_log
					WHERE id NOT IN (SELECT id FROM memory_evolution_log ORDER BY created_at DESC LIMIT ?)
				`).run(evolutionMax).changes ?? 0,
			);

			// High-frequency sensors otherwise grow this table without bound (~1.2 KB per
			// observation, tens of thousands per week). Keep the newest 5,000 per source.
			worldObservations = Number(
				db.prepare(`
					DELETE FROM world_observations WHERE id IN (
						SELECT id FROM (
							SELECT id, ROW_NUMBER() OVER (PARTITION BY source ORDER BY observed_at DESC, id DESC) AS rowNumber
							FROM world_observations
						) WHERE rowNumber > 5000
					)
					AND id NOT IN (SELECT observation_id FROM world_attribute_projection
						UNION SELECT observation_id FROM world_relations
						UNION SELECT observation_id FROM world_relation_projection)
					AND id NOT IN (SELECT evidence_observation_id FROM world_identity_links WHERE evidence_observation_id IS NOT NULL)
				`).run().changes ?? 0,
			);

			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
		const approvalSnapshots = pruneApprovalSnapshots(new Set(
			(db.prepare("SELECT id FROM action_authorizations").all() as Array<{ id: string }>).map((row) => row.id),
		));
		const totalDeleted =
			securityAudit +
			deliveredOutbox +
			conversationTraces +
			approvalRequests +
			actionAuthorizations +
			worldObservations +
			memoryEvolutionLog;
		if (totalDeleted > 0) {
			try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch { /* best-effort checkpoint */ }
		}
		let vacuumed = false;
		try {
			const pageCount = Number((db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0);
			const freelistCount = Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);
			if (pageCount > 0 && freelistCount >= 512 && freelistCount / pageCount >= 0.25) {
				db.exec("VACUUM;");
				db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
				vacuumed = true;
			}
		} catch {
			// Best-effort VACUUM; never break maintenance if DB is busy
		}
		return {
			securityAudit,
			deliveredOutbox,
			conversationTraces,
			approvalRequests,
			actionAuthorizations,
			approvalSnapshots,
			worldObservations,
			memoryEvolutionLog,
			totalDeleted,
			vacuumed,
		};
	} finally {
		db.close();
	}
}

export interface RunArtifactsPruneReport {
	removedEntries: number;
	keptEntries: number;
}

/**
 * Bound ~/.aether/runs/ artifact sprawl by retaining the newest `maxKeep` run folders
 * (plus anything modified within the last `minAgeHours`) and deleting older stale entries.
 */
export async function pruneStaleRunArtifacts(
	targetRunsDir = join(dataDir, "runs"),
	options: { maxKeep?: number; minAgeHours?: number } = {},
): Promise<RunArtifactsPruneReport> {
	const maxKeep = Math.max(20, options.maxKeep ?? 150);
	const minAgeMs = Math.max(1, options.minAgeHours ?? 24) * 3600_000;
	let entries: Array<{ name: string; mtimeMs: number }> = [];
	try {
		const raw = await readdir(targetRunsDir, { withFileTypes: true });
		for (const entry of raw) {
			if (entry.name.startsWith(".")) continue;
			try {
				const info = await stat(join(targetRunsDir, entry.name));
				entries.push({ name: entry.name, mtimeMs: info.mtimeMs });
			} catch {
				// skip vanished entry
			}
		}
	} catch {
		return { removedEntries: 0, keptEntries: 0 };
	}

	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const cutoff = Date.now() - minAgeMs;
	let removedEntries = 0;
	let keptEntries = 0;

	for (let i = 0; i < entries.length; i += 1) {
		const item = entries[i]!;
		if (i < maxKeep || item.mtimeMs > cutoff) {
			keptEntries += 1;
			continue;
		}
		try {
			await rm(join(targetRunsDir, item.name), { recursive: true, force: true });
			removedEntries += 1;
		} catch {
			keptEntries += 1;
		}
	}
	return { removedEntries, keptEntries };
}
