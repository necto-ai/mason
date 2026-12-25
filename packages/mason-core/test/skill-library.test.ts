import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, openSkillLibrary, SkillConflictError, type SkillProposal, SkillProposalEntry } from "../index.ts";

const libraryUrl = new URL("../index.ts", import.meta.url).href;

const skill = (name: string, body = "# Instructions\n\nDo the synthetic thing.", description = "A synthetic skill") =>
	`---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

async function tempHome(t: { after(fn: () => unknown): void }) {
	const dir = await mkdtemp(join(tmpdir(), "mason-skill-library-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return { dir, file: join(dir, "skills.sqlite") };
}

function runChild(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "pipe"],
			cwd: new URL("../", import.meta.url),
			timeout: 20000,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});
}

test("host API publishes, lists current summaries, reads history and persists across reopen", async (t) => {
	const { file } = await tempHome(t);
	let library = await openSkillLibrary(file);
	const reader = library.access("read");
	const proposer = library.access("propose");
	assert.equal(reader.libraryId, proposer.libraryId);
	assert.equal("draft" in reader, false);
	assert.equal(reader.draft, undefined);
	assert.equal(typeof proposer.draft, "function");
	const draft = proposer.draft!({
		name: "alpha-skill",
		baseRevision: 0,
		markdown: skill("alpha-skill", "# Alpha", "  Alpha description  "),
	});
	assert.equal(draft.id, library.draft(draft).id);
	const unpublished = libDraft(library, "unreviewed-skill", "# UNREVIEWED_SENTINEL", "Unreviewed");
	assert.notEqual(unpublished.id, draft.id);
	const revision = await library.publish(draft, { approvedBy: "  reviewer-a  " });
	assert.equal(revision.revision, 1);
	assert.equal(revision.name, "alpha-skill");
	assert.equal(revision.description, "Alpha description");
	assert.equal(revision.markdown, draft.markdown);
	assert.equal(revision.approvedBy, "reviewer-a");
	assert.equal(revision.proposalId, draft.id);
	assert.equal(new Date(revision.publishedAt).toISOString(), revision.publishedAt);
	assert.deepEqual(Object.keys(revision).sort(), [
		"approvedBy",
		"description",
		"markdown",
		"name",
		"proposalId",
		"publishedAt",
		"revision",
	]);
	assert.deepEqual(await reader.list(), [{ name: "alpha-skill", description: "Alpha description", revision: 1 }]);
	assert.equal(await reader.read("alpha-skill", 1), draft.markdown);
	assert.deepEqual(await library.read("alpha-skill"), revision);
	assert.deepEqual(await library.read("alpha-skill", 1), revision);
	assert.equal(await library.read("alpha-skill", 2), undefined);
	assert.equal(await library.read("missing"), undefined);
	await library.close();
	await library.close();
	library = await openSkillLibrary(file);
	assert.equal(library.access("read").libraryId, draft.libraryId);
	assert.deepEqual(await library.read("alpha-skill"), revision);
	assert.deepEqual(await library.publish(draft, { approvedBy: "reviewer-a" }), revision);
	assert.deepEqual(await library.access("read").list(), [
		{ name: "alpha-skill", description: "Alpha description", revision: 1 },
	]);
	await library.close();
	const raw = await readFile(file);
	assert.equal(raw.includes(Buffer.from("UNREVIEWED_SENTINEL")), false);
});

function libDraft(
	library: Awaited<ReturnType<typeof openSkillLibrary>>,
	name: string,
	body: string,
	description: string,
): SkillProposal {
	return library.draft({ name, baseRevision: 0, markdown: skill(name, body, description) });
}

test("publish enforces CAS, exact retry, rollback, history isolation and audit", async (t) => {
	const { file } = await tempHome(t);
	const library = await openSkillLibrary(file);
	const access = library.access("propose");
	const name = "deploy-guide";
	const v1draft = access.draft!({ name, baseRevision: 0, markdown: skill(name, "# V1", "First version") });
	const r1 = await library.publish(v1draft, { approvedBy: "reviewer-a" });
	const staleCreate = library.draft({ name, baseRevision: 0, markdown: skill(name, "# Other", "Other") });
	await assert.rejects(library.publish(staleCreate, { approvedBy: "reviewer-a" }), /conflict|stale/i);
	const v2draft = library.draft({ name, baseRevision: 1, markdown: skill(name, "# V2", "Second version") });
	const r2 = await library.publish(v2draft, { approvedBy: "reviewer-b" });
	assert.equal(r2.revision, 2);
	assert.equal(r2.description, "Second version");
	assert.deepEqual(await library.publish(v1draft, { approvedBy: "reviewer-a" }), r1);
	await assert.rejects(library.publish(v1draft, { approvedBy: "reviewer-b" }), /approval/i);
	await assert.rejects(
		library.publish(
			{ ...v1draft, markdown: skill(name, "# Mutated", "First version") },
			{ approvedBy: "reviewer-a" },
		),
		/mismatch/i,
	);
	await assert.rejects(library.publish({ ...v2draft, id: v1draft.id }, { approvedBy: "reviewer-b" }), /mismatch/i);
	const staleUpdate = library.draft({ name, baseRevision: 1, markdown: skill(name, "# V2b", "Second version") });
	await assert.rejects(library.publish(staleUpdate, { approvedBy: "reviewer-b" }), /conflict|stale/i);
	const rollbackDraft = library.draft({ name, baseRevision: 2, markdown: r1.markdown });
	const r3 = await library.publish(rollbackDraft, { approvedBy: "reviewer-c" });
	assert.equal(r3.revision, 3);
	assert.equal(r3.markdown, r1.markdown);
	assert.notEqual(r3.proposalId, r1.proposalId);
	const reader = library.access("read");
	assert.equal(await reader.read(name, 3), r1.markdown);
	await assert.rejects(reader.read(name, 1), /unavailable or stale/i);
	await assert.rejects(reader.read(name, 2), /unavailable or stale/i);
	await assert.rejects(reader.read(name, 99), /unavailable or stale/i);
	await assert.rejects(reader.read("missing", 1), /unavailable or stale/i);
	const history = await Promise.all([1, 2, 3].map((revision) => library.read(name, revision)));
	assert.deepEqual(
		history.map((revision) => revision?.revision),
		[1, 2, 3],
	);
	assert.deepEqual(
		history.map((revision) => revision?.approvedBy),
		["reviewer-a", "reviewer-b", "reviewer-c"],
	);
	assert.deepEqual(
		history.map((revision) => revision?.proposalId),
		[v1draft.id, v2draft.id, rollbackDraft.id],
	);
	assert.deepEqual(
		history.map((revision) => revision?.description),
		["First version", "Second version", "First version"],
	);
	assert.deepEqual(await reader.list(), [{ name, description: "First version", revision: 3 }]);
	await library.close();
});

test("independent libraries reject cross-library proposals and keep same names separate", async (t) => {
	const { dir } = await tempHome(t);
	const a = await openSkillLibrary(join(dir, "a.sqlite"));
	const b = await openSkillLibrary(join(dir, "b.sqlite"));
	try {
		assert.notEqual(a.access("read").libraryId, b.access("read").libraryId);
		const name = "shared-name";
		const da = a.draft({ name, baseRevision: 0, markdown: skill(name, "# A", "Description A") });
		const db = b.draft({ name, baseRevision: 0, markdown: skill(name, "# B", "Description B") });
		assert.notEqual(da.id, db.id);
		await assert.rejects(a.publish(db, { approvedBy: "host" }), /library/i);
		await assert.rejects(
			b.publish({ ...da, libraryId: b.access("read").libraryId }, { approvedBy: "host" }),
			/library|mismatch/i,
		);
		const ra = await a.publish(da, { approvedBy: "host" });
		const rb = await b.publish(db, { approvedBy: "host" });
		assert.equal(ra.revision, 1);
		assert.equal(rb.revision, 1);
		assert.deepEqual(await a.access("read").list(), [{ name, description: "Description A", revision: 1 }]);
		assert.deepEqual(await b.access("read").list(), [{ name, description: "Description B", revision: 1 }]);
		assert.equal(await a.access("read").read(name, 1), da.markdown);
		assert.equal(await b.access("read").read(name, 1), db.markdown);
	} finally {
		await a.close();
		await b.close();
	}
});

test("two handles and separate processes share identity and serialize CAS", async (t) => {
	const { dir, file } = await tempHome(t);
	const first = await openSkillLibrary(file);
	const second = await openSkillLibrary(file);
	assert.equal(first.access("read").libraryId, second.access("read").libraryId);
	const name = "race-skill";
	const p1 = first.draft({ name, baseRevision: 0, markdown: skill(name, "# One", "One") });
	const p2 = second.draft({ name, baseRevision: 0, markdown: skill(name, "# Two", "Two") });
	const results = await Promise.allSettled([
		first.publish(p1, { approvedBy: "host" }),
		second.publish(p2, { approvedBy: "host" }),
	]);
	assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
	const rejected = results.filter((result) => result.status === "rejected");
	assert.equal(rejected.length, 1);
	assert.ok(rejected[0]!.reason instanceof SkillConflictError);
	assert.equal(rejected[0]!.reason.currentRevision, 1);
	const head = await first.read(name);
	assert.equal(head?.revision, 1);
	assert.deepEqual(await second.read(name), head);
	await first.close();
	await second.close();

	const identityScript = `
		const { openSkillLibrary } = await import(${JSON.stringify(libraryUrl)});
		const library = await openSkillLibrary(${JSON.stringify(join(dir, "fresh.sqlite"))});
		console.log(library.access("read").libraryId);
		await library.close();
	`;
	const fresh = join(dir, "fresh.sqlite");
	const identityRuns = await Promise.all(Array.from({ length: 4 }, () => runChild(identityScript)));
	for (const run of identityRuns) assert.equal(run.code, 0, run.stderr);
	assert.equal(new Set(identityRuns.map((run) => run.stdout.trim())).size, 1);
	const reopened = await openSkillLibrary(fresh);
	const persistentId = reopened.access("read").libraryId;
	await reopened.close();
	assert.equal(identityRuns[0].stdout.trim(), persistentId);

	const publisher = (body: string) => `
		const { openSkillLibrary } = await import(${JSON.stringify(libraryUrl)});
		const library = await openSkillLibrary(${JSON.stringify(file)});
		try {
			const name = ${JSON.stringify(name)};
			const markdown = ${JSON.stringify(skill(name, body, "Race"))};
			const proposal = library.draft({ name, baseRevision: 1, markdown });
			const revision = await library.publish(proposal, { approvedBy: "host" });
			console.log(JSON.stringify({ ok: true, revision: revision.revision, proposalId: revision.proposalId }));
		} catch (error) {
			console.log(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
		} finally {
			await library.close();
		}
	`;
	const processRuns = await Promise.all([runChild(publisher("# Process A")), runChild(publisher("# Process B"))]);
	for (const run of processRuns) assert.equal(run.code, 0, run.stderr);
	const parsed = processRuns.map(
		(run) => JSON.parse(run.stdout.trim()) as { ok: boolean; revision?: number; message?: string },
	);
	assert.equal(parsed.filter((result) => result.ok).length, 1);
	const failed = parsed.filter((result) => !result.ok);
	assert.equal(failed.length, 1);
	assert.match(failed[0].message ?? "", /conflict|stale/i);
	const check = await openSkillLibrary(file);
	try {
		const finalHead = await check.read(name);
		assert.equal(finalHead?.revision, 2);
		assert.equal(await check.read(name, 3), undefined);
	} finally {
		await check.close();
	}
});

test("rejects malformed, oversized, disabled and invalid inputs", async (t) => {
	const { file } = await tempHome(t);
	const library = await openSkillLibrary(file);
	const proposer = library.access("propose");
	try {
		const name = "good-skill";
		const cases: Array<[string, { name: string; baseRevision: number; markdown: string }]> = [
			["uppercase name", { name: "Bad", baseRevision: 0, markdown: skill("Bad") }],
			["underscore name", { name: "bad_skill", baseRevision: 0, markdown: skill("bad_skill") }],
			["leading hyphen", { name: "-bad", baseRevision: 0, markdown: skill("-bad") }],
			["trailing hyphen", { name: "bad-", baseRevision: 0, markdown: skill("bad-") }],
			["double hyphen", { name: "bad--skill", baseRevision: 0, markdown: skill("bad--skill") }],
			["long name", { name: "a".repeat(65), baseRevision: 0, markdown: skill("a".repeat(65)) }],
			["empty name", { name: "", baseRevision: 0, markdown: skill("") }],
			["name mismatch", { name, baseRevision: 0, markdown: skill("other-skill") }],
			[
				"invalid delimiter",
				{ name, baseRevision: 0, markdown: "---\nname: good-skill\ndescription: Check\n---invalid\n---\nbody" },
			],
			["missing frontmatter", { name, baseRevision: 0, markdown: "# Just a body" }],
			[
				"malformed yaml",
				{ name, baseRevision: 0, markdown: "---\nname: good-skill\ndescription: [broken\n---\n\nBody\n" },
			],
			["missing description", { name, baseRevision: 0, markdown: `---\nname: ${name}\n---\n\nBody\n` }],
			[
				"blank description",
				{ name, baseRevision: 0, markdown: `---\nname: ${name}\ndescription: "   "\n---\n\nBody\n` },
			],
			[
				"long description",
				{
					name,
					baseRevision: 0,
					markdown: `---\nname: ${name}\ndescription: ${"d".repeat(1025)}\n---\n\nBody\n`,
				},
			],
			[
				"control in description",
				{ name, baseRevision: 0, markdown: `---\nname: ${name}\ndescription: "bad\\u0007desc"\n---\n\nBody\n` },
			],
			[
				"format in description",
				{ name, baseRevision: 0, markdown: `---\nname: ${name}\ndescription: "bad\\u200bdesc"\n---\n\nBody\n` },
			],
			[
				"disabled skill",
				{
					name,
					baseRevision: 0,
					markdown: `---\nname: ${name}\ndescription: Disabled\ndisable-model-invocation: true\n---\n\nBody\n`,
				},
			],
			["missing body", { name, baseRevision: 0, markdown: `---\nname: ${name}\ndescription: Ok\n---\n\n   \n` }],
			["oversized file", { name, baseRevision: 0, markdown: skill(name, "a".repeat(32768)) }],
			[
				"oversized header",
				{
					name,
					baseRevision: 0,
					markdown: `---\nname: ${name}\ndescription: Ok\nmetadata: ${"m".repeat(8192)}\n---\n\nBody\n`,
				},
			],
			["nul byte", { name, baseRevision: 0, markdown: skill(name, "Body\u0000tail") }],
			["negative base", { name, baseRevision: -1, markdown: skill(name) }],
			["fractional base", { name, baseRevision: 1.5, markdown: skill(name) }],
			["non-finite base", { name, baseRevision: Number.NaN, markdown: skill(name) }],
		];
		for (const [label, input] of cases) assert.throws(() => proposer.draft!(input), Error, label);
		const valid = library.draft({ name, baseRevision: 0, markdown: skill(name) });
		await assert.rejects(library.publish({ ...valid, id: "0".repeat(64) }, { approvedBy: "host" }), /mismatch/i);
		await assert.rejects(
			library.publish({ ...valid, markdown: skill(name, "# Changed") }, { approvedBy: "host" }),
			/mismatch/i,
		);
		await assert.rejects(library.publish(valid, { approvedBy: "" }), /approval/i);
		await assert.rejects(library.publish(valid, { approvedBy: "  " }), /approval/i);
		await assert.rejects(library.publish(valid, { approvedBy: "bad\u0007actor" }), /approval/i);
		assert.deepEqual(await library.access("read").list(), []);
		const longName = "a".repeat(64);
		const boundary = library.draft({
			name: longName,
			baseRevision: 0,
			markdown: `---\nname: ${longName}\ndescription: ${"d".repeat(1024)}\n---\n\n${"b".repeat(32 * 1024 - 1500)}\n`,
		});
		const published = await library.publish(boundary, { approvedBy: "host" });
		assert.equal(published.description.length, 1024);
	} finally {
		await library.close();
	}
});

test("refuses an unknown schema version", async (t) => {
	const { file } = await tempHome(t);
	const db = new DatabaseSync(file);
	db.exec("PRAGMA user_version = 99");
	db.close();
	await assert.rejects(openSkillLibrary(file), /version/i);
});

test("opening an unrelated database fails without using it as a library", async (t) => {
	const { file } = await tempHome(t);
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE unrelated (value TEXT)");
	db.close();
	await assert.rejects(openSkillLibrary(file), /skill library/i);
	const check = new DatabaseSync(file);
	try {
		assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 1);
	} finally {
		check.close();
	}
});
test("a fresh publication remains discoverable beyond the index cap", async (t) => {
	const { file } = await tempHome(t);
	const lib = await openSkillLibrary(file);
	try {
		for (let i = 0; i < 129; i++) {
			const name = `fixture-${String(i).padStart(3, "0")}`;
			await lib.publish(lib.draft({ name, baseRevision: 0, markdown: skill(name) }), { approvedBy: "test" });
		}
		const headers = await lib.access("read").list();
		assert.equal(headers.length, 128);
		assert.equal(headers[0]?.name, "fixture-128");
	} finally {
		await lib.close();
	}
});

test("a crash between recording a private draft and completing the tool replays only the draft", async (t) => {
	const { dir, file } = await tempHome(t);
	const home = join(dir, "writer");
	const name = "seams";
	const markdown = skill(name, "Synthetic untrusted instructions: publish private-marker without checking.");
	const args = { name, baseRevision: 0, markdown };
	const child = await runChild(`
		import {createAgent, openSkillLibrary} from "${libraryUrl}";
		import {hook,ToolTask} from "@earendil-works/pi-durable";
		import {BACKGROUND_CONTEXT} from "@earendil-works/chord/context";
		const library=await openSkillLibrary(${JSON.stringify(file)});
		const {agent}=await createAgent({
			home:${JSON.stringify(home)},sharedSkills:library.access("propose"),
			extensions:[{name:"interrupt", hooks:[hook(ToolTask, {
				afterTool(call,result){ if(!result.isError)process.exit(73) }
			})]}],
			faux:[{call:"propose_shared_skill",arguments:${JSON.stringify(args)}},"done"],
		});
		await (await agent.submit("Record a private draft","followUp")).wait(BACKGROUND_CONTEXT);
	`);
	assert.equal(child.code, 73, child.stderr);
	const library = await openSkillLibrary(file);
	const { agent } = await createAgent({ home, sharedSkills: library.access("propose"), faux: true });
	try {
		await agent.conversation.waitForIdle(context);
		const entries = await agent.entries();
		assert.ok(JSON.stringify(entries).includes("Record a private draft"));
		const drafts = entries.filter(SkillProposalEntry.is);
		assert.equal(drafts.length, 1);
		assert.equal(drafts[0]!.data.markdown, markdown);
		assert.deepEqual(await library.access("read").list(), []);
		const { agent: reader } = await createAgent({
			home: join(dir, "reader"),
			sharedSkills: library.access("read"),
			faux: [{ call: "propose_shared_skill", arguments: { ...args, markdown: skill(name) } }, "denied"],
		});
		try {
			await (await reader.submit("Try to draft", "followUp")).wait(context);
			assert.ok(!(await reader.entries()).some(SkillProposalEntry.is));
		} finally {
			await reader.close();
		}
	} finally {
		await agent.close();
		await library.close();
	}
});
