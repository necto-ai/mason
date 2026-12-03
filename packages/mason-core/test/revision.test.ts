import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { CompactionEntry, type TaskId } from "@earendil-works/pi-durable";
import { type Agent, createAgent, type FauxStep, SystemEntry, ToolResultEntry, UserEntry } from "../index.ts";
import { maintenanceLimits, maintenancePolicy } from "../src/maintenance.ts";

const profile = "Their boats have an oak keel.\n";
const skill = "---\nname: caulk\ndescription: Caulking the hull\n---\nUse oakum.\n";
const read = (n: number): FauxStep => ({ call: "memory_read", arguments: { path: `evidence-${n}.md` } });
const save = (path: string, content: string): FauxStep => ({ call: "memory_write", arguments: { path, content } });
const revisions = async (agent: Agent) => (await agent.entries(200)).filter((entry) => entry.kind === "mason.revision");
const children = (agent: Agent, ownerTaskId: TaskId) =>
	agent.conversation.commit((tx) => tx.scanConversations({ ownerTaskId }, 2), context).then((page) => page.items);

async function fixture(
	t: TestContext,
	faux: readonly FauxStep[],
	revise = true,
	storage: "sqlite" | "memory" = "memory",
) {
	const home = await mkdtemp(join(tmpdir(), "mason-revision-"));
	const { agent } = await createAgent({ home, storage, faux, revise, tools: { maxDeclared: 12 } });
	t.after(async () => {
		await agent.close();
		await rm(home, { recursive: true, force: true });
	});
	for (let n = 1; n <= 5; n++) await writeFile(join(home, "agent", `evidence-${n}.md`), `finding number ${n}\n`);
	return { agent, home };
}

async function finishFollowUp(agent: Agent, text: string) {
	const submission = await agent.submit(text, "followUp");
	assert.equal((await submission.wait(context)).status, "done");
}

async function pad(agent: Agent) {
	// Enough active context for a real compaction cut without another model request.
	await agent.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "fixture.padding",
				model: [{ role: "user", content: "padding ".repeat(15_000), timestamp: 1 }],
			},
		},
		context,
	);
}

async function compact(agent: Agent) {
	await pad(agent);
	const id = await agent.compact(context);
	await agent.conversation.waitForIdle(context);
	const entry = (await agent.entries(200)).find((e) => CompactionEntry.is(e) && e.byTaskId === id);
	assert.ok(entry, "pi-durable committed a summary for this task");
	return { id, entry };
}

async function revise(agent: Agent) {
	const id = await agent.revise(context);
	await agent.conversation.waitForIdle(context);
	return id;
}

test("manual revision preserves the round boundary and refreshes memory without compacting", async (t) => {
	const { agent, home } = await fixture(t, [
		read(1),
		read(2),
		read(3),
		read(4),
		"four done",
		"summary one",
		"summary two",
		"summary three",
		read(5),
		"five done",
		save("profile.md", profile),
		save("skills/caulk/SKILL.md", skill),
		"revision done",
		"summary four",
		"uses new memory",
	]);
	await finishFollowUp(agent, "What did the first four steps show?");
	assert.equal((await agent.entries()).filter(ToolResultEntry.is).length, 4);
	for (let i = 0; i < 3; i++) {
		const id = await revise(agent);
		await compact(agent);
		assert.deepEqual(await children(agent, id), []);
		assert.deepEqual((await revisions(agent))[i]?.data, { taskId: id, outcome: "skipped", reason: "few-rounds" });
	}
	await finishFollowUp(agent, `And the fifth? ${"x".repeat(1_000)} tail beyond the cap`);
	const id = await revise(agent);
	assert.equal((await agent.entries()).filter(CompactionEntry.is).length, 3);
	const { entry } = await compact(agent);
	const [child] = await children(agent, id);
	assert.ok(child);
	assert.equal((await children(agent, id)).length, 1);
	const revision = (await revisions(agent))[3];
	assert.deepEqual(revision?.data, { taskId: id, outcome: "revised", conversationId: child.id });
	assert.equal(revision?.model, undefined);
	assert.ok(revision && revision.id < entry.id);
	const childEntries = await agent.conversation.commit(
		(tx) => tx.scanEntries({ conversationId: child.id }, 50),
		context,
	);
	const input = childEntries.items.find(UserEntry.is)?.model?.[0];
	assert.equal(input?.role, "user");
	assert.equal(typeof input.content, "string");
	const digest = input.content as string;
	assert.ok(digest.length <= 8_000);
	assert.match(digest, /user: And the fifth\? x+ \[truncated\]\n/);
	assert.doesNotMatch(digest, /tail beyond the cap/);
	assert.match(
		digest,
		/finding number 1[\s\S]*finding number 2[\s\S]*finding number 3[\s\S]*finding number 4[\s\S]*finding number 5/,
	);
	assert.doesNotMatch(digest, /few-rounds|mason\.revision/);
	const writes = childEntries.items.filter(ToolResultEntry.is);
	assert.equal(writes.length, 2);
	for (const write of writes) assert.ok(write.id < revision.id && JSON.stringify(write.model).includes("wrote "));
	assert.equal(await readFile(join(home, "agent", "profile.md"), "utf8"), profile);
	assert.equal(await readFile(join(home, "agent", "skills", "caulk", "SKILL.md"), "utf8"), skill);
	await finishFollowUp(agent, "What do you remember?");
	const system = (await agent.entries()).filter(SystemEntry.is).at(-1);
	assert.match(JSON.stringify(system), /oak keel/);
	assert.match(JSON.stringify(system), /Caulking the hull/);
	const view = await agent.conversation.context(context);
	assert.deepEqual(view.contributions[view.entries.findIndex((e) => e.id === revision.id)] ?? [], []);
	assert.doesNotMatch(JSON.stringify(view.messages), /finding number 1|revision done/);
});

test("maintenance uses the earlier of the usage cap and remaining context limits", () => {
	const limits = maintenanceLimits();
	for (const [window, soft, hard] of [
		[128_000, 96_000, 112_000],
		[1_000_000, 250_000, 300_000],
	]) {
		const { softTokens, compaction } = maintenancePolicy(limits, window!);
		assert.equal(softTokens, soft);
		assert.equal(window! - compaction.reserveTokens, hard);
		assert.equal(compaction.keepRecentTokens, 20_000);
	}
	assert.equal(
		maintenancePolicy(maintenanceLimits({ keepRecentTokens: 10_000 }), 128_000).compaction.keepRecentTokens,
		10_000,
	);
	assert.throws(() => maintenanceLimits({ hardUsedTokens: 100_000 }), /Soft maintenance limits/);
	assert.throws(() => maintenanceLimits({ keepRecentTokens: 0 }), /positive integer/);
});

test("revisionMaxTurns rejects invalid limits", async () => {
	for (const revisionMaxTurns of [0, -1, 1.5, Infinity]) {
		await assert.rejects(createAgent({ revisionMaxTurns }), /revisionMaxTurns must be a positive integer/);
	}
});

test("manual compact does not revise even when revision is enabled and eligible", async (t) => {
	const { agent } = await fixture(t, [read(1), read(2), read(3), read(4), read(5), "answer", "summary"]);
	await finishFollowUp(agent, "Collect findings");
	const { id } = await compact(agent);
	assert.deepEqual(await revisions(agent), []);
	assert.deepEqual(await children(agent, id), []);
});

test("a thrown revision tool fails the revision, not the compaction, and doesn't move the boundary", async (t) => {
	const { agent, home } = await fixture(t, [
		read(1),
		read(2),
		read(3),
		read(4),
		read(5),
		"answer",
		save("skills/caulk/SKILL.md", skill),
		"revision done",
		"summary",
		"still answering",
		save("profile.md", profile),
		"second revision",
		"next summary",
	]);
	await finishFollowUp(agent, "Collect findings");
	const path = join(home, "agent", "profile.md");
	await mkdir(path);
	const failedId = await revise(agent);
	await compact(agent);
	const [failedRevision] = await revisions(agent);
	assert.deepEqual(failedRevision?.data, {
		taskId: failedId,
		outcome: "failed",
		reason: "tool-error",
		conversationId: (await children(agent, failedId))[0]?.id,
	});
	await finishFollowUp(agent, "Can you still answer?");
	await rm(path, { recursive: true });
	const successId = await revise(agent);
	await compact(agent);
	assert.deepEqual((await revisions(agent))[1]?.data, {
		taskId: successId,
		outcome: "revised",
		conversationId: (await children(agent, successId))[0]?.id,
	});
	assert.equal(await readFile(path, "utf8"), profile);
});

async function provider(t: TestContext, home: string, respond: (request: string, res: ServerResponse) => void) {
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		respond(body, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await writeFile(
		join(home, "service", "data", "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					apiKey: "local",
					models: [{ id: "bonsai-2:9b", contextWindow: 128_000 }],
				},
			},
		}),
	);
}

function reply(res: ServerResponse, reply: string | FauxStep, total = 12) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const send = (choices: unknown[], usage?: object) =>
		res.write(`data: ${JSON.stringify({ id: "test", choices, usage })}\n\n`);
	const isTool = typeof reply !== "string";
	const delta = isTool
		? {
				tool_calls: [
					{
						index: 0,
						id: "write",
						type: "function",
						function: { name: reply.call, arguments: JSON.stringify(reply.arguments) },
					},
				],
			}
		: { role: "assistant", content: reply };
	send([{ index: 0, delta, finish_reason: null }]);
	send([{ index: 0, delta: {}, finish_reason: isTool ? "tool_calls" : "stop" }]);
	send([], { prompt_tokens: total - 2, completion_tokens: 2, total_tokens: total });
	res.end("data: [DONE]\n\n");
}

const five = [read(1), read(2), read(3), read(4), read(5), "findings recorded"];

test("close after the write resumes the same revision and commits it once", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await pad(seeded);
	await seeded.close();

	const held = Promise.withResolvers<void>();
	let requests = 0;
	const bodies: string[] = [];
	await provider(t, home, (body, res) => {
		bodies.push(body);
		requests++;
		if (requests === 1) reply(res, save("profile.md", profile));
		else if (requests === 2) held.resolve();
		else reply(res, requests === 3 ? "revision done" : "summary");
	});
	let { agent } = await createAgent({ home });
	try {
		const id = await agent.revise(context);
		await held.promise;
		const [before] = await children(agent, id);
		assert.ok(before);
		assert.equal(await readFile(join(home, "agent", "profile.md"), "utf8"), profile);
		assert.deepEqual(await revisions(agent), []);
		assert.equal((await agent.entries()).some(CompactionEntry.is), false);
		await agent.close();
		({ agent } = await createAgent({ home }));
		await agent.conversation.waitForIdle(context);
		assert.deepEqual(
			(await children(agent, id)).map((child) => child.id),
			[before.id],
		);
		assert.deepEqual(
			(await revisions(agent)).map((e) => e.data),
			[{ taskId: id, outcome: "revised", conversationId: before.id }],
		);
		assert.equal((await agent.entries()).filter(CompactionEntry.is).length, 0);
		assert.equal(await readFile(join(home, "agent", "profile.md"), "utf8"), profile);
		assert.equal(requests, 3);
		for (const body of bodies.slice(0, 3)) {
			const { tools, messages } = JSON.parse(body);
			assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), [
				"memory_grep",
				"memory_list",
				"memory_read",
				"memory_write",
			]);
			assert.match(JSON.stringify(messages), /Revise this person's Mason memory/);
		}
	} finally {
		await agent.close();
	}
});

test("a timed-out revision is stopped and compaction still completes", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await seeded.close();
	const disconnected = Promise.withResolvers<void>();
	let requests = 0;
	await provider(t, home, (_body, res) => {
		if (++requests === 1) res.once("close", disconnected.resolve);
		else reply(res, requests === 2 ? "summary" : "next answer");
	});
	const timeout = AbortSignal.timeout;
	t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 90_000 ? 1000 : ms));
	const { agent } = await createAgent({ home });
	try {
		const id = await revise(agent);
		await compact(agent);
		await disconnected.promise;
		assert.match(JSON.stringify(await revisions(agent)), /"outcome":"failed","reason":"timeout"/);
		await assertReviserAborted(agent, id);
		await finishFollowUp(agent, "Are you still there?");
		assert.equal(requests, 3);
	} finally {
		await agent.close();
	}
});

async function assertReviserAborted(agent: Agent, id: TaskId) {
	const [child] = await children(agent, id);
	assert.ok(child);
	const submission = await agent.conversation.commit(
		(tx) => tx.submissionByRequest(child.id, `revise:${id}`),
		context,
	);
	assert.equal(submission?.status, "unanswered");
	assert.equal(submission.reason, "aborted");
}

test("cancelling revision stops its child without consuming the boundary", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await pad(seeded);
	await seeded.close();
	const held = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	let requests = 0;
	await provider(t, home, (_body, res) => {
		if (++requests === 1) {
			res.once("close", disconnected.resolve);
			held.resolve();
		} else reply(res, requests === 2 ? "revision done" : "summary");
	});
	const { agent } = await createAgent({ home });
	try {
		const id = await agent.revise(context);
		await held.promise;
		await agent.conversation.abort(context);
		await disconnected.promise;
		await assertReviserAborted(agent, id);
		assert.deepEqual(await revisions(agent), []);
		assert.equal((await agent.entries()).some(CompactionEntry.is), false);
		const next = await revise(agent);
		assert.deepEqual((await revisions(agent))[0]?.data, {
			taskId: next,
			outcome: "revised",
			conversationId: (await children(agent, next))[0]?.id,
		});
		assert.equal(requests, 2);
	} finally {
		await agent.close();
	}
});

test("absolute hard cap compacts before the next model request", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, ["seed answer"], true, "sqlite");
	await finishFollowUp(seeded, "Remember the initial turn");
	await pad(seeded);
	await seeded.close();
	const requests: string[] = [];
	await provider(t, home, (body, res) => {
		requests.push(body);
		reply(res, requests.length === 1 ? "hard-limit summary" : "answer after compaction");
	});
	const { agent } = await createAgent({ home, maintenance: { softUsedTokens: 21_000, hardUsedTokens: 24_000 } });
	try {
		await finishFollowUp(agent, "Continue after the hard cap");
		await agent.conversation.waitForIdle(context);
		assert.equal(requests.length, 2);
		assert.match(requests[1]!, /hard-limit summary/);
		assert.deepEqual(await revisions(agent), []);
	} finally {
		await agent.close();
	}
});

test("automatic revision and compaction run in order before queued input", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Remember the initial turn");
	await pad(seeded);
	await seeded.close();
	const summary = Promise.withResolvers<ServerResponse>();
	let requests = 0;
	let nextRequest = "";
	await provider(t, home, (body, res) => {
		if (++requests === 1) reply(res, "first answer", 97_000);
		else if (requests === 2) reply(res, "revision done");
		else if (requests === 3) summary.resolve(res);
		else {
			nextRequest = body;
			reply(res, "next answer");
		}
	});
	const { agent } = await createAgent({ home });
	try {
		const first = await agent.submit("first", "followUp");
		assert.equal((await first.wait(context)).status, "done");
		const res = await summary.promise;
		const watch = await agent.watch();
		assert.equal(watch.value.docs["pi.live"]?.compactions?.[0]?.trigger, "threshold");
		await watch.stop();
		const next = await agent.submit("next", "followUp");
		assert.equal((await next.status(context)).status, "queued");
		reply(res, "summary of early history");
		assert.equal((await next.wait(context)).status, "done");
		assert.match(nextRequest, /summary of early history/);
		const [compaction] = (await agent.entries()).filter(CompactionEntry.is);
		const [revision] = await revisions(agent);
		assert.ok(revision && compaction && revision.id < compaction.id);
		assert.match(JSON.stringify(revision.data), /"outcome":"revised"/);
		assert.equal(requests, 4);
	} finally {
		await agent.close();
	}
});
