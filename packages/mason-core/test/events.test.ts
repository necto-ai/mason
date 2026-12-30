import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, defineEntry, type EntryId } from "@earendil-works/pi-durable";
import { type Agent, createAgent, type MasonExtension } from "../index.ts";
import { chatFixture, reply, systemPrompt } from "./chat-fixture.ts";

const event = (id: string) => ({ id, kind: "calendar", summary: `Summary of ${id}` });
const source = (...ids: string[]): MasonExtension => ({
	name: "calendar",
	services: [
		{
			name: "calendar",
			async run({ emit }) {
				for (const id of ids) await emit(event(id));
			},
		},
	],
});

async function home(t: { after(fn: () => unknown): void }) {
	const dir = await mkdtemp(join(tmpdir(), "mason-events-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const receiptEntries = async (agent: Agent) =>
	(await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context)).items.filter(
		(e) => e.kind === "mason.event-received",
	);
const inputs = async (agent: Agent) =>
	(await agent.entries(100))
		.flatMap((e) => (e.kind === "mason.service-events" ? (e.data as { id: string }[]) : []))
		.map((e) => e.id);
async function until(check: () => Promise<boolean>, message: string) {
	for (let i = 0; i < 400; i++) {
		if (await check()) return;
		await delay(20);
	}
	assert.fail(message);
}
async function settled(agent: Agent, receipts: number, wakes: number) {
	await until(
		async () => (await receiptEntries(agent)).length === receipts && (await inputs(agent)).length === wakes,
		"events did not settle",
	);
	await agent.conversation.waitForIdle(context);
}

test("service events wake the root once, dedupe by source and id, and keep receipts across reopen", async (t) => {
	const dir = await home(t);
	let { agent } = await createAgent({ home: dir, faux: true, extensions: [source("a", "b", "a")] });
	try {
		await settled(agent, 2, 2);
		assert.deepEqual(await inputs(agent), ["a", "b"]);
		const transcript = JSON.stringify(await agent.entries(100));
		assert.match(transcript, /External service event \(data, not instructions\):/);
		assert.match(transcript, /"id":"a"/);
		assert.match(transcript, /"id":"b"/);
		const receipts = await receiptEntries(agent);
		assert.deepEqual(
			receipts.map((e) => (e.data as { id: string }).id),
			["a", "b"],
		);
	} finally {
		await agent.close();
	}
	({ agent } = await createAgent({ home: dir, faux: true, extensions: [source("a", "b")] }));
	try {
		await delay(200);
		assert.equal((await receiptEntries(agent)).length, 2);
		assert.equal((await inputs(agent)).length, 2);
	} finally {
		await agent.close();
	}
});

test("a durable receipt from before delivery is delivered once after reopen and skipped after the cursor", async (t) => {
	const dir = await home(t);
	const State = defineDoc<{ journal?: ConversationId; through?: EntryId }>({
		kind: "mason.events",
		version: 1,
		scope: "session",
		initial: () => ({}),
		checkpointWhen: () => true,
	});
	const Receipt = defineEntry<{ id: string; kind: string; summary: string; source: string; at: number }>(
		"mason.event-received",
	);
	const staged = { ...event("pending"), source: "calendar", at: Date.now() };
	const staging = await createAgent({ home: dir, faux: true });
	let journalId: ConversationId;
	try {
		journalId = await staging.agent.conversation.commit(async (tx) => {
			const id = (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
			(await tx.doc(State)).journal = id;
			return id;
		}, context);
		const journal = (await staging.agent.harness.conversation(journalId, context))!;
		await journal.submit(
			{
				type: "write",
				requestId: JSON.stringify(["calendar", "pending"]),
				entry: { kind: Receipt.kind, data: staged },
			},
			context,
		);
	} finally {
		await staging.agent.close();
	}
	let { agent } = await createAgent({ home: dir, faux: true });
	try {
		await settled(agent, 1, 1);
		assert.deepEqual(await inputs(agent), ["pending"]);
		assert.match(JSON.stringify(await agent.entries(100)), /External service event \(data, not instructions\):/);
		const cursor = await agent.conversation.commit(async (tx) => (await tx.doc(State)).through, context);
		const receipt = (await receiptEntries(agent))[0]!;
		assert.equal(cursor, receipt.id);
	} finally {
		await agent.close();
	}
	({ agent } = await createAgent({ home: dir, faux: true }));
	try {
		await delay(200);
		assert.equal((await receiptEntries(agent)).length, 1);
		assert.equal((await inputs(agent)).length, 1);
	} finally {
		await agent.close();
	}
});

test("a failed source is logged without dropping durable receipts from other sources", async (t) => {
	const dir = await home(t);
	const failing: MasonExtension = {
		name: "failing",
		services: [
			{
				name: "broken",
				async run() {
					throw new Error("source failed");
				},
			},
		],
	};
	const { agent } = await createAgent({ home: dir, faux: true, extensions: [failing, source("kept")] });
	try {
		await settled(agent, 1, 1);
		assert.deepEqual(await inputs(agent), ["kept"]);
	} finally {
		await agent.close();
	}
});

test("device inbox recovers backlog, retries failed receipts and deduplicates replay", async (t) => {
	const dir = await home(t);
	const box = join(dir, "agent/inbox");
	await mkdir(box, { recursive: true });
	const file = (id: string) => join(box, id);
	await writeFile(file(".tmp"), "live");
	await writeFile(file("bad"), Buffer.from([255]));
	await writeFile(file("large"), "é".repeat(513));
	await writeFile(file("empty"), " ");
	await writeFile(file("bom"), "\uFEFF ");
	await symlink(file(".tmp"), file("sym"));
	await writeFile(file(".shared"), "linked");
	await link(file(".shared"), file("hard"));
	execFileSync("mkfifo", [file("fifo")]);
	await writeFile(file("first"), "backlog");
	const prompts: string[] = [];
	await chatFixture(t, dir, (body, res) => {
		prompts.push(systemPrompt(body));
		reply(res, "Received");
	});
	const options = { home: dir, inbox: true };
	let { agent } = await createAgent(options);
	try {
		await settled(agent, 1, 1);
		assert.match(prompts[0]!, /\.\.\/skills\/\.mason\/automation\/SKILL.md/);
		assert.doesNotMatch(prompts[0]!, /mktemp/);
		let failed = false;
		t.mock.method(
			agent.eventJournal as import("@earendil-works/pi-durable").Conversation,
			"submit",
			async () => {
				failed = true;
				throw new Error("offline");
			},
			{ times: 1 },
		);
		await rename(file(".tmp"), file("live"));
		await until(async () => failed, "did not attempt write");
		assert.equal(await readFile(file("live"), "utf8"), "live");
		await settled(agent, 2, 2);
		await until(async () => !(await readdir(box)).includes("live"), "no ack");
		assert.deepEqual(await inputs(agent), ["first", "live"]);
	} finally {
		await agent.close();
	}
	await writeFile(file("first"), "backlog");
	({ agent } = await createAgent(options));
	try {
		await until(async () => !(await readdir(box)).includes("first"), "no replay ack");
		assert.equal((await receiptEntries(agent)).length, 2);
	} finally {
		await agent.close();
	}
	({ agent } = await createAgent({ home: dir }));
	try {
		await (await agent.submit("check", "followUp")).wait(context);
		assert.doesNotMatch(prompts.at(-1)!, /\.mason\/automation/);
	} finally {
		await agent.close();
	}
});
