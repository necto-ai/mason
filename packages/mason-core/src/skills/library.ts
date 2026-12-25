import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type Draft, MAX_LIST, UNSAFE_TEXT, validateSkill } from "./format.ts";

const SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 2_000;
const MAX_APPROVER = 256;
const UNAVAILABLE = "Skill unavailable or stale";
const COLUMNS =
	"name, description, markdown, revision, approved_by AS approvedBy, published_at AS publishedAt, proposal_id AS proposalId";

export type SkillProposal = Draft & { readonly libraryId: string; readonly id: string };
export type SkillHeader = { readonly name: string; readonly description: string; readonly revision: number };
export type SkillRevision = SkillHeader & {
	readonly markdown: string;
	readonly approvedBy: string;
	readonly publishedAt: string;
	readonly proposalId: string;
};

export interface SkillAccess {
	readonly libraryId: string;
	list(): Promise<readonly SkillHeader[]>;
	read(name: string, revision: number): Promise<string>;
	readonly draft?: (input: Draft) => SkillProposal;
}

export interface SkillLibrary {
	access(mode: "read" | "propose"): SkillAccess;
	draft(input: Draft): SkillProposal;
	publish(proposal: SkillProposal, approval: { approvedBy: string }): Promise<SkillRevision>;
	read(name: string, revision?: number): Promise<SkillRevision | undefined>;
	close(): Promise<void>;
}

export class SkillConflictError extends Error {
	readonly currentRevision: number;
	constructor(currentRevision: number) {
		super("Skill revision conflict");
		this.name = "SkillConflictError";
		this.currentRevision = currentRevision;
	}
}

const proposalId = (libraryId: string, name: string, baseRevision: number, markdown: string) =>
	createHash("sha256")
		.update(JSON.stringify([libraryId, name, baseRevision, markdown]))
		.digest("hex");

function transaction<T>(db: DatabaseSync, work: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

function initialize(db: DatabaseSync): string {
	return transaction(db, () => {
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (version === SCHEMA_VERSION) {
			const id = db.prepare("SELECT id FROM mason_skill_library").get()?.id;
			if (typeof id !== "string" || !id) throw new Error("Missing skill library identity");
			return id;
		}
		if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())
			throw new Error("Not an empty database or supported skill library version");
		db.exec(`CREATE TABLE mason_skill_library (id TEXT PRIMARY KEY);
			CREATE TABLE revisions (
				seq INTEGER PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL,
				proposal_id TEXT NOT NULL UNIQUE, markdown TEXT NOT NULL, description TEXT NOT NULL,
				approved_by TEXT NOT NULL, published_at TEXT NOT NULL, UNIQUE (name, revision)
			);
			PRAGMA user_version = ${SCHEMA_VERSION};`);
		const id = randomUUID();
		db.prepare("INSERT INTO mason_skill_library (id) VALUES (?)").run(id);
		return id;
	});
}

/** Open a dedicated host-side database. One owner closes it after all consumers. */
export async function openSkillLibrary(file: string): Promise<SkillLibrary> {
	if (!file) throw new TypeError("Expected a skill library path");
	if (file !== ":memory:") {
		// Restrict a new file without changing permissions or closing a descriptor on an open SQLite file.
		try {
			closeSync(openSync(file, "ax", 0o600));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
	let libraryId: string;
	try {
		libraryId = initialize(db);
	} catch (error) {
		db.close();
		throw error;
	}
	const draft = ({ name, baseRevision, markdown }: Draft): SkillProposal => {
		validateSkill({ name, baseRevision, markdown });
		return { libraryId, id: proposalId(libraryId, name, baseRevision, markdown), name, baseRevision, markdown };
	};
	const access = (mode: "read" | "propose"): SkillAccess => {
		if (mode !== "read" && mode !== "propose") throw new Error("Invalid skill access mode");
		const base: SkillAccess = {
			libraryId,
			async list(): Promise<SkillHeader[]> {
				const rows = db
					.prepare(
						`SELECT name, description, revision FROM revisions r
					 WHERE revision = (SELECT MAX(revision) FROM revisions WHERE name = r.name)
					 ORDER BY seq DESC LIMIT ?`,
					)
					.all(MAX_LIST);
				return rows.map((row) => ({ ...row }) as SkillHeader);
			},
			async read(name: string, revision: number): Promise<string> {
				if (typeof name !== "string" || !Number.isSafeInteger(revision) || revision < 1)
					throw new Error(UNAVAILABLE);
				const row = db
					.prepare(
						`SELECT markdown FROM revisions
						 WHERE name = ? AND revision = ?
						   AND revision = (SELECT MAX(revision) FROM revisions WHERE name = ?)`,
					)
					.get(name, revision, name) as { markdown?: unknown } | undefined;
				if (!row || typeof row.markdown !== "string") throw new Error(UNAVAILABLE);
				return row.markdown;
			},
		};
		return Object.freeze(mode === "propose" ? { ...base, draft } : base);
	};
	const publish = async (proposal: SkillProposal, approval: { approvedBy: string }): Promise<SkillRevision> => {
		const { libraryId: owner, id, name, baseRevision, markdown } = proposal;
		if (owner !== libraryId) throw new Error("Skill proposal library mismatch");
		const description = validateSkill({ name, baseRevision, markdown });
		if (id !== proposalId(libraryId, name, baseRevision, markdown))
			throw new Error("Skill proposal content mismatch");
		if (!approval || typeof approval !== "object" || typeof approval.approvedBy !== "string")
			throw new Error("Invalid skill approval");
		const approvedBy = approval.approvedBy.trim();
		if (!approvedBy || !approvedBy.isWellFormed() || approvedBy.length > MAX_APPROVER || UNSAFE_TEXT.test(approvedBy))
			throw new Error("Invalid skill approval");
		return transaction(db, () => {
			const existing = db.prepare(`SELECT ${COLUMNS} FROM revisions WHERE proposal_id = ?`).get(id) as
				| SkillRevision
				| undefined;
			if (existing) {
				if (existing.name !== name || existing.markdown !== markdown)
					throw new Error("Skill proposal content mismatch");
				if (existing.approvedBy !== approvedBy) throw new Error("Skill approval mismatch");
				return { ...existing };
			}
			const head = db.prepare("SELECT MAX(revision) AS revision FROM revisions WHERE name = ?").get(name);
			const current = Number(head?.revision ?? 0);
			if (current !== baseRevision) throw new SkillConflictError(current);
			const revision = current + 1;
			const publishedAt = new Date().toISOString();
			db.prepare(
				`INSERT INTO revisions (name, revision, proposal_id, markdown, description, approved_by, published_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run(name, revision, id, markdown, description, approvedBy, publishedAt);
			return { name, description, markdown, revision, approvedBy, publishedAt, proposalId: id };
		});
	};
	const read = async (name: string, revision?: number): Promise<SkillRevision | undefined> => {
		if (typeof name !== "string") return undefined;
		const row =
			revision === undefined
				? db.prepare(`SELECT ${COLUMNS} FROM revisions WHERE name = ? ORDER BY revision DESC LIMIT 1`).get(name)
				: Number.isSafeInteger(revision) && revision >= 1
					? db.prepare(`SELECT ${COLUMNS} FROM revisions WHERE name = ? AND revision = ?`).get(name, revision)
					: undefined;
		return row ? ({ ...row } as SkillRevision) : undefined;
	};
	return {
		access,
		draft,
		publish,
		read,
		async close() {
			if (db.isOpen) db.close();
		},
	};
}
