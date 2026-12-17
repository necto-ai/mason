import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type Agent, createAgent } from "../index.ts";
import { type ChatRequest, chatFixture, reply, systemPrompt } from "./chat-fixture.ts";

const textOf = (body: ChatRequest) =>
	body.messages
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message)))
		.join("\n");

const isFlush = (body: ChatRequest) => textOf(body).includes("quick memory capture");
const isSummary = (body: ChatRequest) => textOf(body).includes("context summarization assistant");

async function homeFor(t: TestContext, label: string) {
	const home = await mkdtemp(join(tmpdir(), `mason-${label}-`));
	t.after(() => rm(home, { recursive: true, force: true }));
	return home;
}

async function seedConversation(agent: Agent, text: string) {
	await agent.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "fixture.chat",
				model: [
					{ role: "user", content: text, timestamp: 1 },
					fauxAssistantMessage(`I heard: ${text}`, { timestamp: 2 }),
				],
			},
		},
		context,
	);
}

async function pad(agent: Agent) {
	await agent.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "fixture.padding",
				model: [{ role: "user", content: "padding ".repeat(15_000), timestamp: 3 }],
			},
		},
		context,
	);
}

async function compact(agent: Agent) {
	const id = await agent.compact(context);
	await agent.conversation.waitForIdle(context);
	return id;
}

const rawFiles = async (home: string) =>
	(await readdir(join(home, "agent", "log", "raw")).catch(() => [] as string[])).filter((name) =>
		name.endsWith(".md"),
	);

const datedLogs = async (home: string) =>
	(await readdir(join(home, "agent", "log"))).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name));

test(
	"small conversations without tool rounds flush once and issues.md reaches the next prompt",
	{ timeout: 15_000 },
	async (t) => {
		const home = await homeFor(t, "flush");
		const requests: ChatRequest[] = [];
		let flushes = 0;
		let summaries = 0;
		await chatFixture(t, home, (body, res) => {
			requests.push(body);
			if (isFlush(body)) {
				flushes++;
				reply(res, JSON.stringify({ notes: "Boiler keeps leaking.", issues: "- Open: boiler leak." }));
			} else if (isSummary(body)) {
				summaries++;
				reply(res, "Summary of the early conversation.");
			} else {
				reply(res, "Still open: boiler leak.");
			}
		});
		let { agent } = await createAgent({ home });
		try {
			await seedConversation(agent, "The boiler keeps leaking.");
			await pad(agent);
			await compact(agent);
			assert.equal(flushes, 1);
			assert.equal(summaries, 1);
			const flushRequest = requests.find(isFlush)!;
			assert.match(textOf(flushRequest), /The boiler keeps leaking/);
			assert.doesNotMatch(textOf(flushRequest), /tool result/i);
			const raws = await rawFiles(home);
			assert.equal(raws.length, 1);
			assert.match(await readFile(join(home, "agent", "log", "raw", raws[0]!), "utf8"), /The boiler keeps leaking/);
			const logs = await datedLogs(home);
			assert.equal(logs.length, 1);
			const note = await readFile(join(home, "agent", "log", logs[0]!), "utf8");
			assert.equal(note.match(/Boiler keeps leaking\./g)?.length, 1);
			assert.equal(await readFile(join(home, "agent", "issues.md"), "utf8"), "- Open: boiler leak.");
		} finally {
			await agent.close();
		}
		({ agent } = await createAgent({ home }));
		try {
			const next = await agent.submit("What is still open?", "followUp");
			assert.equal((await next.wait(context)).status, "done");
			const prompt = systemPrompt(requests.at(-1)!);
			assert.match(prompt, /<issues>\n- Open: boiler leak\.\n<\/issues>/);
			const agents = await rawFiles(home);
			assert.equal(agents.length, 1);
			const logs = await datedLogs(home);
			assert.equal(
				await readFile(join(home, "agent", "log", logs[0]!), "utf8").then(
					(text) => text.match(/Boiler keeps leaking\./g)?.length,
				),
				1,
			);
		} finally {
			await agent.close();
		}
	},
);

test(
	"a model failure keeps the raw excerpt and a later flush writes notes and advances",
	{ timeout: 15_000 },
	async (t) => {
		const home = await homeFor(t, "flush-model-fail");
		let flushes = 0;
		let summaries = 0;
		await chatFixture(t, home, (body, res) => {
			if (isFlush(body)) {
				flushes++;
				if (flushes === 1) {
					res.statusCode = 503;
					res.end("model unavailable");
					return;
				}
				reply(res, JSON.stringify({ notes: "Recovered note.", issues: "- Open: retry worked." }));
			} else if (isSummary(body)) {
				summaries++;
				reply(res, "Summary of the early conversation.");
			} else reply(res, "Answer.");
		});
		const { agent } = await createAgent({ home });
		t.after(() => agent.close());
		await seedConversation(agent, "Remember the failed flush evidence.");
		await pad(agent);
		await compact(agent);
		assert.equal(flushes, 1);
		assert.equal(summaries, 1);
		let raws = await rawFiles(home);
		assert.equal(raws.length, 1);
		assert.match(await readFile(join(home, "agent", "log", "raw", raws[0]!), "utf8"), /failed flush evidence/);
		assert.equal((await datedLogs(home)).length, 0);
		await assert.rejects(readFile(join(home, "agent", "issues.md"), "utf8"));

		await seedConversation(agent, "New evidence after the failed flush.");
		await pad(agent);
		await compact(agent);
		assert.equal(flushes, 2);
		raws = await rawFiles(home);
		assert.equal(raws.length, 2);
		const contents = await Promise.all(raws.map((name) => readFile(join(home, "agent", "log", "raw", name), "utf8")));
		const oldRaw = contents.find((text) => text.includes("failed flush evidence"));
		const newRaw = contents.find((text) => text.includes("New evidence after the failed flush"));
		assert.ok(oldRaw && newRaw && oldRaw !== newRaw);
		assert.doesNotMatch(newRaw, /failed flush evidence/);
		assert.doesNotMatch(oldRaw, /New evidence after the failed flush/);
		const logs = await datedLogs(home);
		assert.equal(logs.length, 1);
		const log = await readFile(join(home, "agent", "log", logs[0]!), "utf8");
		assert.match(log, /Recovered note\./);
		assert.equal(log.match(/Recovered note\./g)?.length, 1);
		assert.equal(await readFile(join(home, "agent", "issues.md"), "utf8"), "- Open: retry worked.");
	},
);

test(
	"a device failure records the failure, still commits compaction, and retries after repair",
	{ timeout: 15_000 },
	async (t) => {
		const home = await homeFor(t, "flush-device-fail");
		let flushes = 0;
		const errors: string[] = [];
		t.mock.method(console, "error", (...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		});
		await chatFixture(t, home, (body, res) => {
			if (isFlush(body)) {
				flushes++;
				reply(res, JSON.stringify({ notes: "Device repaired note.", issues: "- Open: device fix." }));
			} else if (isSummary(body)) reply(res, "Summary of the early conversation.");
			else reply(res, "Answer.");
		});
		const { agent } = await createAgent({ home });
		t.after(() => agent.close());
		const log = join(home, "agent", "log");
		await rm(log, { recursive: true, force: true });
		await writeFile(log, "not a directory");
		await seedConversation(agent, "Evidence survives a device failure.");
		await pad(agent);
		const id = await compact(agent);
		assert.ok((await agent.entries(100)).some((entry) => entry.kind === "pi.compaction" && entry.byTaskId === id));
		assert.equal(flushes, 0);
		assert.ok(errors.some((line) => /compaction flush device failed/.test(line)));
		await unlink(log);
		await seedConversation(agent, "New evidence after device repair.");
		await pad(agent);
		await compact(agent);
		assert.equal(flushes, 1);
		const raws = await rawFiles(home);
		assert.equal(raws.length, 1);
		assert.match(await readFile(join(home, "agent", "log", "raw", raws[0]!), "utf8"), /device failure/);
		assert.match(await readFile(join(home, "agent", "log", "raw", raws[0]!), "utf8"), /device repair/);
		const logs = await datedLogs(home);
		assert.match(await readFile(join(home, "agent", "log", logs[0]!), "utf8"), /Device repaired note\./);
		assert.equal(await readFile(join(home, "agent", "issues.md"), "utf8"), "- Open: device fix.");
	},
);

test(
	"a compaction with no new entries skips the flush and does not duplicate capture",
	{ timeout: 15_000 },
	async (t) => {
		const home = await homeFor(t, "flush-skip");
		let flushes = 0;
		let summaries = 0;
		await chatFixture(t, home, (body, res) => {
			if (isFlush(body)) {
				flushes++;
				reply(res, JSON.stringify({ notes: "Once only.", issues: "- Open: one issue." }));
			} else if (isSummary(body)) {
				summaries++;
				reply(res, "Summary of the early conversation.");
			} else reply(res, "Answer.");
		});
		const { agent } = await createAgent({ home });
		t.after(() => agent.close());
		await seedConversation(agent, "Capture this range once.");
		await pad(agent);
		await compact(agent);
		assert.equal(flushes, 1);
		assert.equal(summaries, 1);
		// A second manual compaction with nothing new must not re-capture the flushed range.
		await compact(agent);
		assert.equal(flushes, 1);
		assert.equal(summaries, 1);
		assert.equal((await agent.entries(100)).filter((entry) => entry.kind === "pi.compaction").length, 1);
		const raws = await rawFiles(home);
		assert.equal(raws.length, 1);
		const logs = await datedLogs(home);
		assert.equal(
			await readFile(join(home, "agent", "log", logs[0]!), "utf8").then(
				(text) => text.match(/Once only\./g)?.length,
			),
			1,
		);
	},
);
