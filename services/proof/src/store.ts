import { DatabaseSync } from "node:sqlite";
import type { ArtifactRef, CheckConclusion, Claim, Finding, RunRecord } from "./types.ts";

export interface PrRow {
	readonly repo: string;
	readonly number: number;
	readonly headSha?: string;
	readonly baseSha?: string;
	readonly pendingSha?: string;
	readonly pendingBaseSha?: string;
	readonly pendingTriggerId?: string;
	readonly pendingNotes?: string;
	readonly pendingExplicit?: boolean;
	readonly commentId?: string;
	readonly passSha?: string;
	readonly latestRunId?: string;
	readonly updatedAt: number;
}

export interface DismissalRow {
	readonly repo: string;
	readonly number: number;
	readonly target: string;
	readonly reason?: string;
	readonly actor: string;
	readonly at: number;
}

export interface OutboxRow {
	readonly id: number;
	readonly key: string;
	readonly kind: "comment" | "check";
	readonly runId: string;
	readonly payload: string;
	readonly status: "pending" | "sending" | "done";
	readonly attempts: number;
}

export interface StoredArtifact {
	readonly ref: ArtifactRef;
	readonly repo: string;
	readonly number: number;
	readonly runId: string;
	readonly bytes?: Uint8Array;
	readonly text?: string;
}

function optional<T>(value: T | null | undefined): T | undefined {
	return value === null || value === undefined ? undefined : value;
}

export class ProofStore {
	readonly #db: DatabaseSync;

	private constructor(db: DatabaseSync) {
		this.#db = db;
		this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS prs (
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				head_sha TEXT,
				base_sha TEXT,
				pending_sha TEXT,
				pending_base_sha TEXT,
				pending_trigger_id TEXT,
				pending_notes TEXT,
				pending_explicit INTEGER NOT NULL DEFAULT 0,
				comment_id TEXT,
				pass_sha TEXT,
				latest_run_id TEXT,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (repo, number)
			);
			CREATE TABLE IF NOT EXISTS runs (
				id TEXT PRIMARY KEY,
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				head_sha TEXT NOT NULL,
				base_sha TEXT NOT NULL,
				status TEXT NOT NULL,
				trigger_kind TEXT NOT NULL,
				trigger_id TEXT NOT NULL,
				explicit INTEGER NOT NULL,
				notes TEXT,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				ended_at INTEGER,
				lease_owner TEXT,
				lease_expires INTEGER,
				fence INTEGER NOT NULL DEFAULT 0,
				revision INTEGER NOT NULL DEFAULT 0,
				attempts INTEGER NOT NULL DEFAULT 0,
				check_id TEXT,
				check_sha TEXT,
				check_conclusion TEXT,
				stopped_reason TEXT,
				report_body TEXT,
				pr_json TEXT
			);
			CREATE INDEX IF NOT EXISTS runs_by_pr ON runs(repo, number, created_at);
			CREATE TABLE IF NOT EXISTS triggers (
				trigger_id TEXT PRIMARY KEY,
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				run_id TEXT,
				at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS claims (
				run_id TEXT NOT NULL,
				id TEXT NOT NULL,
				data TEXT NOT NULL,
				PRIMARY KEY (run_id, id)
			);
			CREATE TABLE IF NOT EXISTS findings (
				run_id TEXT NOT NULL,
				id TEXT NOT NULL,
				data TEXT NOT NULL,
				PRIMARY KEY (run_id, id)
			);
			CREATE TABLE IF NOT EXISTS dismissals (
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				target TEXT NOT NULL,
				reason TEXT,
				actor TEXT NOT NULL,
				at INTEGER NOT NULL,
				PRIMARY KEY (repo, number, target)
			);
			CREATE TABLE IF NOT EXISTS skips (
				id TEXT PRIMARY KEY,
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				head_sha TEXT NOT NULL,
				reason TEXT NOT NULL,
				at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				key TEXT NOT NULL UNIQUE,
				kind TEXT NOT NULL,
				run_id TEXT NOT NULL,
				payload TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending',
				attempts INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS artifacts (
				id TEXT PRIMARY KEY,
				repo TEXT NOT NULL,
				number INTEGER NOT NULL,
				run_id TEXT NOT NULL,
				ref TEXT NOT NULL,
				bytes BLOB,
				text TEXT,
				created_at INTEGER NOT NULL
			);
		`);
	}

	static open(path: string): ProofStore {
		return new ProofStore(new DatabaseSync(path));
	}

	static memory(): ProofStore {
		return new ProofStore(new DatabaseSync(":memory:"));
	}

	close(): void {
		this.#db.close();
	}

	transaction<T>(fn: () => T): T {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const value = fn();
			this.#db.exec("COMMIT");
			return value;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	getPr(repo: string, number: number): PrRow | undefined {
		const row = this.#db.prepare("SELECT * FROM prs WHERE repo = ? AND number = ?").get(repo, number) as
			| Record<string, unknown>
			| undefined;
		if (!row) return undefined;
		return {
			repo: String(row.repo),
			number: Number(row.number),
			headSha: optional(row.head_sha as string | null),
			baseSha: optional(row.base_sha as string | null),
			pendingSha: optional(row.pending_sha as string | null),
			pendingBaseSha: optional(row.pending_base_sha as string | null),
			pendingTriggerId: optional(row.pending_trigger_id as string | null),
			pendingNotes: optional(row.pending_notes as string | null),
			pendingExplicit: Number(row.pending_explicit ?? 0) === 1,
			commentId: optional(row.comment_id as string | null),
			passSha: optional(row.pass_sha as string | null),
			latestRunId: optional(row.latest_run_id as string | null),
			updatedAt: Number(row.updated_at),
		};
	}

	upsertPr(row: PrRow): void {
		this.#db
			.prepare(
				`INSERT INTO prs (repo, number, head_sha, base_sha, pending_sha, pending_base_sha, pending_trigger_id,
					pending_notes, pending_explicit, comment_id, pass_sha, latest_run_id, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(repo, number) DO UPDATE SET
					head_sha=excluded.head_sha, base_sha=excluded.base_sha, pending_sha=excluded.pending_sha,
					pending_base_sha=excluded.pending_base_sha, pending_trigger_id=excluded.pending_trigger_id,
					pending_notes=excluded.pending_notes, pending_explicit=excluded.pending_explicit,
					comment_id=excluded.comment_id, pass_sha=excluded.pass_sha, latest_run_id=excluded.latest_run_id,
					updated_at=excluded.updated_at`,
			)
			.run(
				row.repo,
				row.number,
				row.headSha ?? null,
				row.baseSha ?? null,
				row.pendingSha ?? null,
				row.pendingBaseSha ?? null,
				row.pendingTriggerId ?? null,
				row.pendingNotes ?? null,
				row.pendingExplicit ? 1 : 0,
				row.commentId ?? null,
				row.passSha ?? null,
				row.latestRunId ?? null,
				row.updatedAt,
			);
	}

	insertRun(run: RunRecord): void {
		this.#db
			.prepare(
				`INSERT INTO runs (id, repo, number, head_sha, base_sha, status, trigger_kind, trigger_id, explicit, notes,
					created_at, started_at, ended_at, lease_owner, lease_expires, fence, revision, attempts, check_id, check_sha,
					check_conclusion, stopped_reason, report_body, pr_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.id,
				run.repo,
				run.number,
				run.headSha,
				run.baseSha,
				run.status,
				run.triggerKind,
				run.triggerId,
				run.explicit ? 1 : 0,
				run.notes ?? null,
				run.createdAt,
				run.startedAt ?? null,
				run.endedAt ?? null,
				run.leaseOwner ?? null,
				run.leaseExpires ?? null,
				run.fence,
				run.revision,
				run.attempts,
				run.checkId ?? null,
				run.checkSha ?? null,
				run.checkConclusion ?? null,
				run.stoppedReason ?? null,
				run.reportBody ?? null,
				run.pr ? JSON.stringify(run.pr) : null,
			);
	}

	#runFromRow(row: Record<string, unknown>): RunRecord {
		return {
			id: String(row.id),
			repo: String(row.repo),
			number: Number(row.number),
			headSha: String(row.head_sha),
			baseSha: String(row.base_sha),
			status: String(row.status) as RunRecord["status"],
			triggerKind: String(row.trigger_kind) as RunRecord["triggerKind"],
			triggerId: String(row.trigger_id),
			explicit: Number(row.explicit) === 1,
			notes: optional(row.notes as string | null),
			createdAt: Number(row.created_at),
			startedAt: optional(row.started_at as number | null) as number | undefined,
			endedAt: optional(row.ended_at as number | null) as number | undefined,
			leaseOwner: optional(row.lease_owner as string | null),
			leaseExpires: optional(row.lease_expires as number | null) as number | undefined,
			fence: Number(row.fence),
			revision: Number(row.revision ?? 0),
			attempts: Number(row.attempts),
			checkId: optional(row.check_id as string | null),
			checkSha: optional(row.check_sha as string | null),
			checkConclusion: optional(row.check_conclusion as CheckConclusion | null),
			stoppedReason: optional(row.stopped_reason as string | null),
			reportBody: optional(row.report_body as string | null),
			pr: row.pr_json ? (JSON.parse(String(row.pr_json)) as RunRecord["pr"]) : undefined,
		};
	}

	getRun(id: string): RunRecord | undefined {
		const row = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.#runFromRow(row) : undefined;
	}

	updateRun(id: string, patch: Partial<RunRecord>): void {
		const fields: string[] = [];
		const values: (string | number | null)[] = [];
		const add = (column: string, value: unknown) => {
			fields.push(`${column} = ?`);
			values.push(
				value === undefined || value === null
					? null
					: typeof value === "object"
						? JSON.stringify(value)
						: (value as string | number),
			);
		};
		const map: [keyof RunRecord, string][] = [
			["status", "status"],
			["startedAt", "started_at"],
			["endedAt", "ended_at"],
			["leaseOwner", "lease_owner"],
			["leaseExpires", "lease_expires"],
			["fence", "fence"],
			["revision", "revision"],
			["attempts", "attempts"],
			["checkId", "check_id"],
			["checkSha", "check_sha"],
			["checkConclusion", "check_conclusion"],
			["stoppedReason", "stopped_reason"],
			["reportBody", "report_body"],
			["notes", "notes"],
			["pr", "pr_json"],
		];
		for (const [key, column] of map) {
			if (Object.hasOwn(patch, key)) add(column, patch[key] as string | number | null | undefined);
		}
		if (fields.length === 0) return;
		values.push(id);
		this.#db.prepare(`UPDATE runs SET ${fields.join(", ")} WHERE id = ?`).run(...values);
	}

	/** CAS update: applies only when the run still has the expected status and fence. */
	updateRunFenced(
		id: string,
		expected: { status: RunRecord["status"]; fence: number },
		patch: Partial<RunRecord>,
	): boolean {
		const before = this.getRun(id);
		if (!before || before.status !== expected.status || before.fence !== expected.fence) return false;
		this.updateRun(id, patch);
		return true;
	}

	listRuns(repo?: string, number?: number): RunRecord[] {
		const rows =
			repo !== undefined && number !== undefined
				? (this.#db
						.prepare("SELECT * FROM runs WHERE repo = ? AND number = ? ORDER BY created_at ASC, rowid ASC")
						.all(repo, number) as Record<string, unknown>[])
				: (this.#db.prepare("SELECT * FROM runs ORDER BY created_at ASC, rowid ASC").all() as Record<
						string,
						unknown
					>[]);
		return rows.map((row) => this.#runFromRow(row));
	}

	activeRun(repo: string, number: number): RunRecord | undefined {
		const rows = this.#db
			.prepare(
				"SELECT * FROM runs WHERE repo = ? AND number = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1",
			)
			.all(repo, number) as Record<string, unknown>[];
		return rows[0] ? this.#runFromRow(rows[0]) : undefined;
	}

	latestPublished(repo: string, number: number): RunRecord | undefined {
		const rows = this.#db
			.prepare(
				"SELECT * FROM runs WHERE repo = ? AND number = ? AND status = 'published' ORDER BY ended_at DESC, rowid DESC LIMIT 1",
			)
			.all(repo, number) as Record<string, unknown>[];
		return rows[0] ? this.#runFromRow(rows[0]) : undefined;
	}

	nextQueuedRun(): RunRecord | undefined {
		const rows = this.#db
			.prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1")
			.all() as Record<string, unknown>[];
		return rows[0] ? this.#runFromRow(rows[0]) : undefined;
	}

	runningRuns(): RunRecord[] {
		return (this.#db.prepare("SELECT * FROM runs WHERE status = 'running'").all() as Record<string, unknown>[]).map(
			(row) => this.#runFromRow(row),
		);
	}

	queuedRunForHead(repo: string, number: number, headSha: string): RunRecord | undefined {
		const rows = this.#db
			.prepare(
				"SELECT * FROM runs WHERE repo = ? AND number = ? AND head_sha = ? AND status IN ('queued','running','published') ORDER BY created_at DESC LIMIT 1",
			)
			.all(repo, number, headSha) as Record<string, unknown>[];
		return rows[0] ? this.#runFromRow(rows[0]) : undefined;
	}

	recordTrigger(triggerId: string, repo: string, number: number, runId: string | undefined, at: number): boolean {
		const result = this.#db
			.prepare("INSERT OR IGNORE INTO triggers (trigger_id, repo, number, run_id, at) VALUES (?, ?, ?, ?, ?)")
			.run(triggerId, repo, number, runId ?? null, at);
		return Number(result.changes) === 1;
	}

	hasTrigger(triggerId: string): boolean {
		return this.#db.prepare("SELECT 1 AS found FROM triggers WHERE trigger_id = ?").get(triggerId) !== undefined;
	}

	updateTriggerRun(triggerId: string, runId: string): void {
		this.#db.prepare("UPDATE triggers SET run_id = ? WHERE trigger_id = ?").run(runId, triggerId);
	}

	putClaim(runId: string, claim: Claim): void {
		this.#db
			.prepare(
				"INSERT INTO claims (run_id, id, data) VALUES (?, ?, ?) ON CONFLICT(run_id, id) DO UPDATE SET data = excluded.data",
			)
			.run(runId, claim.id, JSON.stringify(claim));
	}

	getClaim(runId: string, id: string): Claim | undefined {
		const row = this.#db.prepare("SELECT data FROM claims WHERE run_id = ? AND id = ?").get(runId, id) as
			| { data: string }
			| undefined;
		return row ? (JSON.parse(row.data) as Claim) : undefined;
	}

	replaceClaims(runId: string, claims: readonly Claim[]): void {
		this.#db.prepare("DELETE FROM claims WHERE run_id = ?").run(runId);
		const insert = this.#db.prepare("INSERT INTO claims (run_id, id, data) VALUES (?, ?, ?)");
		for (const claim of claims) insert.run(runId, claim.id, JSON.stringify(claim));
	}

	listClaims(runId: string): Claim[] {
		const rows = this.#db.prepare("SELECT data FROM claims WHERE run_id = ? ORDER BY id").all(runId) as {
			data: string;
		}[];
		return rows.map((row) => JSON.parse(row.data) as Claim);
	}

	putFinding(runId: string, finding: Finding): void {
		this.#db
			.prepare(
				"INSERT INTO findings (run_id, id, data) VALUES (?, ?, ?) ON CONFLICT(run_id, id) DO UPDATE SET data = excluded.data",
			)
			.run(runId, finding.id, JSON.stringify(finding));
	}

	replaceFindings(runId: string, findings: readonly Finding[]): void {
		this.#db.prepare("DELETE FROM findings WHERE run_id = ?").run(runId);
		const insert = this.#db.prepare("INSERT INTO findings (run_id, id, data) VALUES (?, ?, ?)");
		for (const finding of findings) insert.run(runId, finding.id, JSON.stringify(finding));
	}

	listFindings(runId: string): Finding[] {
		const rows = this.#db.prepare("SELECT data FROM findings WHERE run_id = ? ORDER BY id").all(runId) as {
			data: string;
		}[];
		return rows.map((row) => JSON.parse(row.data) as Finding);
	}

	setDismissal(row: DismissalRow): void {
		this.#db
			.prepare(
				`INSERT INTO dismissals (repo, number, target, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(repo, number, target) DO UPDATE SET reason = excluded.reason, actor = excluded.actor, at = excluded.at`,
			)
			.run(row.repo, row.number, row.target, row.reason ?? null, row.actor, row.at);
	}

	removeDismissal(repo: string, number: number, target: string): void {
		this.#db.prepare("DELETE FROM dismissals WHERE repo = ? AND number = ? AND target = ?").run(repo, number, target);
	}

	listDismissals(repo: string, number: number): DismissalRow[] {
		const rows = this.#db
			.prepare("SELECT * FROM dismissals WHERE repo = ? AND number = ? ORDER BY target")
			.all(repo, number) as Record<string, unknown>[];
		return rows.map((row) => ({
			repo: String(row.repo),
			number: Number(row.number),
			target: String(row.target),
			reason: optional(row.reason as string | null),
			actor: String(row.actor),
			at: Number(row.at),
		}));
	}

	recordSkip(id: string, repo: string, number: number, headSha: string, reason: string, at: number): void {
		this.#db
			.prepare("INSERT OR IGNORE INTO skips (id, repo, number, head_sha, reason, at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(id, repo, number, headSha, reason, at);
	}

	enqueueOutbox(key: string, kind: OutboxRow["kind"], runId: string, payload: string): void {
		this.#db
			.prepare("INSERT OR IGNORE INTO outbox (key, kind, run_id, payload, status) VALUES (?, ?, ?, ?, 'pending')")
			.run(key, kind, runId, payload);
	}

	pendingOutbox(): OutboxRow[] {
		const rows = this.#db
			.prepare("SELECT * FROM outbox WHERE status IN ('pending','sending') ORDER BY id ASC")
			.all() as Record<string, unknown>[];
		return rows.map((row) => ({
			id: Number(row.id),
			key: String(row.key),
			kind: String(row.kind) as OutboxRow["kind"],
			runId: String(row.run_id),
			payload: String(row.payload),
			status: String(row.status) as OutboxRow["status"],
			attempts: Number(row.attempts),
		}));
	}

	markOutboxSending(id: number): void {
		this.#db.prepare("UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ?").run(id);
	}

	markOutboxDone(id: number): void {
		this.#db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(id);
	}

	markOutboxPending(id: number): void {
		this.#db.prepare("UPDATE outbox SET status = 'pending' WHERE id = ?").run(id);
	}

	saveArtifact(input: {
		ref: ArtifactRef;
		repo: string;
		number: number;
		runId: string;
		bytes?: Uint8Array;
		text?: string;
		at: number;
	}): void {
		this.#db
			.prepare(
				`INSERT INTO artifacts (id, repo, number, run_id, ref, bytes, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET ref = excluded.ref, bytes = excluded.bytes, text = excluded.text`,
			)
			.run(
				input.ref.id,
				input.repo,
				input.number,
				input.runId,
				JSON.stringify(input.ref),
				input.bytes ?? null,
				input.text ?? null,
				input.at,
			);
	}

	getArtifact(id: string): StoredArtifact | undefined {
		const row = this.#db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
			| Record<string, unknown>
			| undefined;
		if (!row) return undefined;
		return {
			ref: JSON.parse(String(row.ref)) as ArtifactRef,
			repo: String(row.repo),
			number: Number(row.number),
			runId: String(row.run_id),
			bytes: row.bytes instanceof Uint8Array ? row.bytes : undefined,
			text: optional(row.text as string | null),
		};
	}

	hasArtifactForRun(runId: string, id: string): boolean {
		return (
			this.#db.prepare("SELECT 1 AS found FROM artifacts WHERE run_id = ? AND id = ?").get(runId, id) !== undefined
		);
	}
}
