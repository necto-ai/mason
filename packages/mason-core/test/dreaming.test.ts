import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { CompactionEntry, type TaskId } from "@earendil-works/pi-durable";
import { statusLine } from "../../../examples/tui/status.mts";
import type { AgentView } from "../index.ts";
import { type Agent, createAgent, type FauxStep, ToolResultEntry, UserEntry } from "../index.ts";
import { maintenanceLimits, maintenancePolicy } from "../src/maintenance.ts";
import { chatFixture, reply } from "./chat-fixture.ts";

const profile = "Their boats have an oak keel.\n";
const skill = "---\nname: caulk\ndescription: Caulking the hull\n---\nUse oakum.\n";
const read = (n: number): FauxStep => ({ call: "bash", arguments: { command: `cat evidence-${n}.md` } });
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const save = (path: string, content: string): FauxStep => {
	const directory = path.includes("/") ? `../${path.slice(0, path.lastIndexOf("/"))}` : "../";
	return {
		call: "bash",
		arguments: { command: `mkdir -p ${directory} && printf '%s' ${shellQuote(content)} > ../${path}` },
	};
};
const dreams = async (agent: Agent) => (await agent.entries(200)).filter((entry) => entry.kind === "mason.dream");
const memoryPath = (home: string, ...segments: string[]) => join(home, "agent", ...segments);
const children = (agent: Agent, ownerTaskId: TaskId) =>
	agent.conversation.commit((tx) => tx.scanConversations({ ownerTaskId }, 2), context).then((page) => page.items);

async function fixture(
	t: TestContext,
	faux: readonly FauxStep[],
	dreaming = true,
	storage: "sqlite" | "memory" = "memory",
) {
	const home = await mkdtemp(join(tmpdir(), "mason-dream-"));
	const { agent } = await createAgent({ home, storage, faux, dreaming });
	t.after(async () => {
		await agent.close();
		await rm(home, { recursive: true, force: true });
	});
	for (let n = 1; n <= 5; n++)
		await writeFile(join(home, "agent", "workspace", `evidence-${n}.md`), `finding number ${n}\n`);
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

async function lastDream(agent: Agent) {
	const watch = await agent.watch();
	const status = watch.value.docs["pi.live"]?.masonDream;
	await watch.stop();
	assert.equal(status?.running, undefined);
	return status?.last;
}

async function dream(agent: Agent) {
	const id = await agent.dream(context);
	await agent.conversation.waitForIdle(context);
	return id;
}

test("manual dream preserves the round boundary and refreshes memory without compacting", async (t) => {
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
		"dream done",
		"summary four",
		"uses new memory",
	]);
	await finishFollowUp(agent, "What did the first four steps show?");
	assert.equal((await agent.entries()).filter(ToolResultEntry.is).length, 4);
	for (let i = 0; i < 3; i++) {
		const id = await dream(agent);
		await compact(agent);
		assert.deepEqual(await children(agent, id), []);
		assert.deepEqual(await lastDream(agent), { taskId: id, outcome: "skipped", reason: "few-rounds" });
		assert.deepEqual((await dreams(agent))[i]?.data, { taskId: id, outcome: "skipped", reason: "few-rounds" });
	}
	await finishFollowUp(agent, `And the fifth? ${"x".repeat(1_000)} tail beyond the cap`);
	const id = await dream(agent);
	assert.equal((await agent.entries()).filter(CompactionEntry.is).length, 3);
	const { entry } = await compact(agent);
	const [child] = await children(agent, id);
	assert.ok(child);
	assert.equal((await children(agent, id)).length, 1);
	const outcome = (await dreams(agent))[3];
	assert.deepEqual(outcome?.data, { taskId: id, outcome: "dreamed", conversationId: child.id });
	assert.equal(outcome?.model, undefined);
	assert.ok(outcome && outcome.id < entry.id);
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
	assert.doesNotMatch(digest, /few-rounds|mason\.dream/);
	const writes = childEntries.items.filter(ToolResultEntry.is);
	assert.equal(writes.length, 2);
	for (const write of writes)
		assert.ok(write.id < outcome.id && write.model?.[0]?.role === "toolResult" && !write.model[0].isError);
	assert.equal(await readFile(memoryPath(home, "profile.md"), "utf8"), profile);
	assert.equal(await readFile(memoryPath(home, "skills", "caulk", "SKILL.md"), "utf8"), skill);
	await finishFollowUp(agent, "What do you remember?");
	const view = await agent.conversation.context(context);
	assert.deepEqual(view.contributions[view.entries.findIndex((e) => e.id === outcome.id)] ?? [], []);
	assert.doesNotMatch(JSON.stringify(view.messages), /finding number 1|dream done/);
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

test("dreamMaxTurns rejects invalid limits", async () => {
	for (const dreamMaxTurns of [0, -1, 1.5, Infinity]) {
		await assert.rejects(createAgent({ dreamMaxTurns }), /dreamMaxTurns must be a positive integer/);
	}
});

test("manual compact does not dream even when dreaming is enabled and eligible", async (t) => {
	const { agent } = await fixture(t, [read(1), read(2), read(3), read(4), read(5), "answer", "summary"]);
	await finishFollowUp(agent, "Collect findings");
	const { id } = await compact(agent);
	assert.deepEqual(await dreams(agent), []);
	assert.deepEqual(await children(agent, id), []);
});

test("a failed Bash command fails the dream, not the compaction, and doesn't move the boundary", async (t) => {
	const { agent, home } = await fixture(t, [
		read(1),
		read(2),
		read(3),
		read(4),
		read(5),
		"answer",
		save("profile.md", profile),
		"dream done",
		"summary",
		"still answering",
		save("profile.md", profile),
		"second dream",
		"next summary",
	]);
	await finishFollowUp(agent, "Collect findings");
	const path = memoryPath(home, "profile.md");
	await mkdir(path, { recursive: true });
	const failedId = await dream(agent);
	await compact(agent);
	assert.deepEqual(await lastDream(agent), { taskId: failedId, outcome: "failed", reason: "tool-error" });
	const [failedRevision] = await dreams(agent);
	assert.deepEqual(failedRevision?.data, {
		taskId: failedId,
		outcome: "failed",
		reason: "tool-error",
		conversationId: (await children(agent, failedId))[0]?.id,
	});
	await finishFollowUp(agent, "Can you still answer?");
	await rm(path, { recursive: true });
	const successId = await dream(agent);
	await compact(agent);
	assert.deepEqual((await dreams(agent))[1]?.data, {
		taskId: successId,
		outcome: "dreamed",
		conversationId: (await children(agent, successId))[0]?.id,
	});
	assert.equal(await readFile(path, "utf8"), profile);
});

const five = [read(1), read(2), read(3), read(4), read(5), "findings recorded"];

test("close after the write resumes the same dream and commits it once", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await pad(seeded);
	await seeded.close();

	const held = Promise.withResolvers<void>();
	let requests = 0;
	const bodies: string[] = [];
	await chatFixture(t, home, (body, res) => {
		bodies.push(JSON.stringify(body));
		requests++;
		if (requests === 1) reply(res, save("profile.md", profile));
		else if (requests === 2) held.resolve();
		else reply(res, requests === 3 ? "dream done" : "summary");
	});
	const open = () => createAgent({ home });
	let { agent } = await open();
	try {
		const id = await agent.dream(context);
		await held.promise;
		const [before] = await children(agent, id);
		assert.ok(before);
		assert.equal(await readFile(memoryPath(home, "profile.md"), "utf8"), profile);
		assert.deepEqual(await dreams(agent), []);
		assert.equal((await agent.entries()).some(CompactionEntry.is), false);
		await agent.close();
		({ agent } = await open());
		await agent.conversation.waitForIdle(context);
		assert.deepEqual(
			(await children(agent, id)).map((child) => child.id),
			[before.id],
		);
		assert.deepEqual(
			(await dreams(agent)).map((e) => e.data),
			[{ taskId: id, outcome: "dreamed", conversationId: before.id }],
		);
		assert.equal((await agent.entries()).filter(CompactionEntry.is).length, 0);
		assert.equal(await readFile(memoryPath(home, "profile.md"), "utf8"), profile);
		assert.equal(requests, 3);
		for (const body of bodies.slice(0, 3)) {
			const { tools, messages } = JSON.parse(body);
			assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), [
				"bash",
				"read_image",
				"tool_search",
			]);
			assert.match(JSON.stringify(messages), /Dream about this person's Mason memory/);
		}
	} finally {
		await agent.close();
	}
});

test("a timed-out dream is stopped and compaction still completes", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await seeded.close();
	const disconnected = Promise.withResolvers<void>();
	let requests = 0;
	await chatFixture(t, home, (_body, res) => {
		if (++requests === 1) res.once("close", disconnected.resolve);
		else reply(res, requests === 2 ? "summary" : "next answer");
	});
	const timeout = AbortSignal.timeout;
	t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 90_000 ? 1000 : ms));
	const { agent } = await createAgent({ home });
	try {
		const id = await dream(agent);
		await compact(agent);
		await disconnected.promise;
		assert.match(JSON.stringify(await dreams(agent)), /"outcome":"failed","reason":"timeout"/);
		await assertDreamAborted(agent, id);
		await finishFollowUp(agent, "Are you still there?");
		assert.equal(requests, 3);
	} finally {
		await agent.close();
	}
});

async function assertDreamAborted(agent: Agent, id: TaskId) {
	const [child] = await children(agent, id);
	assert.ok(child);
	const submission = await agent.conversation.commit(
		(tx) => tx.submissionByRequest(child.id, `revise:${id}`),
		context,
	);
	assert.equal(submission?.status, "unanswered");
	assert.equal(submission.reason, "aborted");
}

test("cancelling dream stops its child without consuming the boundary", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Make findings");
	await pad(seeded);
	await seeded.close();
	const held = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	let requests = 0;
	await chatFixture(t, home, (_body, res) => {
		if (++requests === 1) {
			res.once("close", disconnected.resolve);
			held.resolve();
		} else reply(res, requests === 2 ? "dream done" : "summary");
	});
	const { agent } = await createAgent({ home });
	try {
		const id = await agent.dream(context);
		await held.promise;
		await agent.conversation.abort(context);
		assert.deepEqual(await lastDream(agent), { taskId: id, outcome: "aborted" });
		await disconnected.promise;
		await assertDreamAborted(agent, id);
		assert.deepEqual(await dreams(agent), []);
		assert.equal((await agent.entries()).some(CompactionEntry.is), false);
		const next = await dream(agent);
		assert.deepEqual((await dreams(agent))[0]?.data, {
			taskId: next,
			outcome: "dreamed",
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
	await chatFixture(t, home, (body, res) => {
		requests.push(JSON.stringify(body));
		reply(res, requests.length === 1 ? "hard-limit summary" : "answer after compaction");
	});
	const { agent } = await createAgent({ home, maintenance: { softUsedTokens: 21_000, hardUsedTokens: 24_000 } });
	try {
		await finishFollowUp(agent, "Continue after the hard cap");
		await agent.conversation.waitForIdle(context);
		assert.equal(requests.length, 2);
		assert.match(requests[1]!, /hard-limit summary/);
		assert.deepEqual(await dreams(agent), []);
	} finally {
		await agent.close();
	}
});

test("automatic dream and compaction run in order before queued input", { timeout: 15_000 }, async (t) => {
	const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
	await finishFollowUp(seeded, "Remember the initial turn");
	await pad(seeded);
	await seeded.close();
	const summary = Promise.withResolvers<ServerResponse>();
	let requests = 0;
	let nextRequest = "";
	await chatFixture(t, home, (body, res) => {
		if (++requests === 1) reply(res, "first answer", 97_000);
		else if (requests === 2) reply(res, "dream done");
		else if (requests === 3) summary.resolve(res);
		else {
			nextRequest = JSON.stringify(body);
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
		const [dream] = await dreams(agent);
		assert.ok(dream && compaction && dream.id < compaction.id);
		assert.match(JSON.stringify(dream.data), /"outcome":"dreamed"/);
		assert.equal(requests, 4);
	} finally {
		await agent.close();
	}
});

test(
	"a manual dream waits for the current tool round, inherits discoveries and runs before a queued message",
	{ timeout: 10000 },
	async (t) => {
		const home = await mkdtemp(join(tmpdir(), "mason-order-"));
		const tool = "mcp__test__record";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { agent } = await createAgent({
			home,
			storage: "memory",
			mcp: {
				test: {
					async listTools() {
						return [{ name: "record", inputSchema: { type: "object" } }];
					},
					async callTool() {
						entered.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "ok" }] };
					},
				},
			},
			faux: [
				{ call: "tool_search", arguments: { query: tool, limit: 1 } },
				...Array.from({ length: 4 }, () => ({ call: tool, arguments: {} })),
				"foreground finished",
				save("profile.md", profile),
				"internal maintenance",
				"queued response",
			],
		});
		t.after(async () => {
			release.resolve();
			await agent.close();
			await rm(home, { recursive: true, force: true });
		});
		const foreground = await agent.submit("Check records", "followUp");
		await entered.promise;
		const id = await agent.dream();
		assert.equal(await agent.dream(), id);
		assert.equal(await lastDream(agent), undefined);
		const queued = await agent.submit("What's next?", "followUp");
		release.resolve();
		assert.equal((await foreground.wait(context)).status, "done");
		assert.equal((await queued.wait(context)).status, "done");
		await agent.conversation.waitForIdle(context);
		const [child] = await children(agent, id);
		assert.ok(child);
		const handle = await agent.harness.conversation(child.id, context);
		assert.deepEqual(
			(await handle!.agent(context)).tools.map((t) => t.name),
			(await agent.conversation.agent(context)).tools.map((t) => t.name),
		);
		assert.equal(await readFile(memoryPath(home, "profile.md"), "utf8"), profile);
		const chat = JSON.stringify(await agent.entries());
		assert.match(chat, /foreground finished.*queued response/);
		assert.doesNotMatch(chat, /internal maintenance/);
	},
);

for (const mode of ["manual", "automatic"])
	test(`${mode} dream: one native watch for running, terminal and reopened status`, { timeout: 15000 }, async (t) => {
		const { agent: seeded, home } = await fixture(t, five, true, "sqlite");
		await finishFollowUp(seeded, "Make findings");
		await seeded.close();
		const hold = Promise.withResolvers<ServerResponse>();
		let requests = 0;
		await chatFixture(t, home, (_body, res) => {
			if (mode === "automatic" && requests++ === 0) reply(res, "answer", 97000);
			else hold.resolve(res);
		});
		const { agent } = await createAgent({ home });
		t.after(() => agent.close());
		const watch = await agent.watch();
		let snapshot = watch.value;
		const running = Promise.withResolvers<AgentView>();
		const terminal = Promise.withResolvers<AgentView>();
		const errors: unknown[] = [];
		watch.start(async (call) => {
			if (call.kind !== "value") throw call.error;
			try {
				snapshot = applyImmutable(snapshot, call.ops);
				assert.deepEqual(snapshot, call.value);
			} catch (error) {
				errors.push(error);
			}
			const status = call.value.docs["pi.live"]?.masonDream;
			if (status?.running) running.resolve(call.value);
			if (status?.last) terminal.resolve(call.value);
		});
		const manual = mode === "manual" ? await agent.dream() : undefined;
		if (mode === "automatic") await finishFollowUp(agent, "Cross the threshold");
		const res = await hold.promise;
		const mid = await agent.watch();
		const id = mid.value.docs["pi.live"]?.masonDream?.running;
		assert.ok(id);
		if (manual) assert.equal(id, manual);
		else assert.notEqual(id, mid.value.docs["pi.live"]?.run?.taskId);
		const active = await running.promise;
		assert.equal(statusLine(active), "dreaming");
		assert.match(statusLine(active, true), new RegExp(`pi.live.masonDream: .*"running":${id}`));
		assert.deepEqual(active.docs["pi.live"]?.masonDream, { running: id });
		assert.deepEqual(mid.value.docs["pi.live"]?.masonDream, { running: id });
		await mid.stop();
		reply(res, "private dream");
		const expected = { last: { taskId: id, outcome: "dreamed" } };
		const done = await terminal.promise;
		assert.doesNotMatch(statusLine(done), /dreaming/);
		assert.match(statusLine(done, true), /"outcome":"dreamed"/);
		assert.deepEqual(done.docs["pi.live"]?.masonDream, expected);
		await agent.conversation.waitForIdle(context);
		const fresh = await agent.watch();
		await t.waitFor(() => assert.deepEqual(snapshot, fresh.value));
		assert.deepEqual(errors, []);
		assert.deepEqual(fresh.value.docs["pi.live"]?.masonDream, expected);
		await fresh.stop();
		await watch.stop();
		await agent.close();
		const { agent: again } = await createAgent({ home, faux: true });
		try {
			const reopened = await again.watch();
			assert.deepEqual(reopened.value.docs["pi.live"]?.masonDream, expected);
			await reopened.stop();
		} finally {
			await again.close();
		}
	});
