import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, GenerationTask, hook, section } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { type Agent, type ConversationId, createAgent, type FauxStep, ToolResultEntry, UserEntry } from "../index.ts";

const context = () => ({ ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(15_000) });
const task = "Inspect the fixture";
const call = (name: string, args: Extract<FauxStep, object>["arguments"]): FauxStep => ({
	call: name,
	arguments: args,
});
const delegate = call("delegate", { task });
const workspace = (home: string) => join(home, "agent", "workspace");

async function fixture(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "mason-delegate-test-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	return home;
}

async function report(agent: Agent) {
	const entry = (await agent.entries()).find(
		(e) => ToolResultEntry.is(e) && e.model?.[0]?.role === "toolResult" && e.model[0].toolName === "delegate",
	);
	const message = entry?.model?.[0];
	assert.equal(message?.role, "toolResult");
	assert.equal(message.isError, false);
	assert.ok(message.details && typeof message.details === "object" && "conversationId" in message.details);
	const id = message.details.conversationId as ConversationId;
	const child = await agent.harness.conversation(id, context());
	assert.ok(child);
	const ownerTaskId = entry?.byTaskId;
	assert.ok(ownerTaskId);
	const { items: owned } = await agent.harness.commit((tx) => tx.scanConversations({ ownerTaskId }, 10), context());
	assert.deepEqual(owned, [{ id, owner: { conversationId: agent.id, taskId: ownerTaskId } }]);
	const requestId = `delegate:${ownerTaskId}`;
	const input = await agent.harness.commit((tx) => tx.submissionByRequest(id, requestId), context());
	assert.ok(input);
	const { items: entries } = await child.entries({ order: "ascending" }, 100, undefined, context());
	const user = entries.filter(UserEntry.is);
	assert.equal(user.length, 1);
	assert.equal(user[0]?.model?.[0]?.role, "user");
	assert.equal(user[0].model[0].content, task);
	return { child, entries, input, text: contentText(message.content) };
}

const privateExtension = defineExtension({
	name: "parent-private",
	sections: [section("private", () => "PARENT ONLY PROMPT")],
	tools: [
		defineTool({
			name: "memory_write",
			description: "Test-only extra permission",
			parameters: obj({}),
			execute: async () => ({ output: [{ type: "text", text: "PARENT ONLY TOOL" }] }),
		}),
	],
});

test("delegate waits for a bounded report from an inspectable child with only stock coding tools", async (t) => {
	const home = await fixture(t);
	const answer = "child ".repeat(900);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		extensions: [privateExtension],
		faux: [
			call("tool_search", { query: "delegate" }),
			delegate,
			call("codemode", {
				code: `
				if (typeof models !== "undefined") throw new Error("unexpected model API");
				if (Object.keys(tools).sort().join() !== "bash,edit,read,write") throw new Error("unexpected tools");
				return await tools.read({ path: "fixture.txt" });`,
			}),
			delegate,
			answer,
			"parent final",
		],
	});
	try {
		await writeFile(join(workspace(home), "fixture.txt"), "child read this workspace");
		const submission = await agent.submit("Hand off", "followUp");
		assert.equal((await submission.wait(context())).status, "done");
		const child = await report(agent);
		assert.equal(child.text, answer.slice(0, 4000));
		assert.equal(child.input.status, "done");
		const final = child.entries.at(-1)?.model?.[0];
		assert.equal(final?.role, "assistant");
		assert.equal(contentText(final.content), answer);
		assert.ok(
			child.entries.some(
				(e) => ToolResultEntry.is(e) && JSON.stringify(e.model).includes("child read this workspace"),
			),
		);
		const refused = child.entries.find(
			(e) => ToolResultEntry.is(e) && e.model?.[0]?.role === "toolResult" && e.model[0].toolName === "delegate",
		);
		assert.equal(refused?.model?.[0]?.role, "toolResult");
		assert.equal(refused.model[0].isError, true);
		const config = await child.child.agent(context());
		assert.deepEqual(config.tools.map((tool) => tool.name).sort(), ["bash", "codemode", "edit", "read", "write"]);
		assert.deepEqual(
			config.sections.map((s) => s.key),
			["instructions"],
		);
		assert.equal(config.cwd, workspace(home));
		assert.deepEqual(config.model, (await agent.conversation.agent(context())).model);
		assert.doesNotMatch(JSON.stringify(child.entries), /PARENT ONLY|memory_write|tool_search/);
		assert.equal((await agent.harness.commit((tx) => tx.scanConversations({}, 10), context())).items.length, 2);
	} finally {
		await agent.close();
	}
});

test("the default turn limit becomes a child report, not a parent failure", async (t) => {
	const home = await fixture(t);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		tools: { maxDeclared: 20 },
		faux: [delegate, ...Array.from({ length: 20 }, () => call("not_a_tool", {})), "parent continued"],
	});
	try {
		assert.equal((await (await agent.submit("Hand off", "followUp")).wait(context())).status, "done");
		const child = await report(agent);
		assert.equal(child.input.status, "unanswered");
		assert.equal(child.input.reason, "turn_limit");
		assert.match(child.text, /unanswered.*turn_limit/);
		assert.match(JSON.stringify((await agent.entries()).at(-1)?.model), /parent continued/);
	} finally {
		await agent.close();
	}
});

test("a child without text returns a report and the parent continues", async (t) => {
	const home = await fixture(t);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		tools: { maxDeclared: 20 },
		faux: [delegate, "", "parent continued"],
	});
	try {
		assert.equal((await (await agent.submit("Hand off", "followUp")).wait(context())).status, "done");
		assert.match((await report(agent)).text, /without a text answer/);
		assert.match(JSON.stringify((await agent.entries()).at(-1)?.model), /parent continued/);
	} finally {
		await agent.close();
	}
});

test("a failed child model is reported without forwarding its diagnostic to the parent", async (t) => {
	const home = await fixture(t);
	const provider = fauxProvider();
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("delegate", { task }), { stopReason: "toolUse" }),
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "private provider diagnostic" }),
		fauxAssistantMessage("parent continued"),
	]);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		tools: { maxDeclared: 20 },
		faux: true,
		extensions: [
			defineExtension({
				name: "script-child-failure",
				hooks: [
					hook(GenerationTask, {
						beforeRequest(_request, api) {
							(api.models as ReturnType<typeof createModels>).setProvider(provider.provider);
							return undefined;
						},
					}),
				],
			}),
		],
	});
	try {
		assert.equal((await (await agent.submit("Hand off", "followUp")).wait(context())).status, "done");
		const child = await report(agent);
		assert.equal(child.input.status, "unanswered");
		assert.equal(child.input.reason, "model_error");
		assert.match(child.text, /unanswered.*model_error/);
		assert.doesNotMatch(JSON.stringify(await agent.entries()), /private provider diagnostic/);
		assert.match(JSON.stringify((await agent.entries()).at(-1)?.model), /parent continued/);
	} finally {
		await agent.close();
	}
});

test("parent abort waits for the running child to settle", async (t) => {
	const home = await fixture(t);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		tools: { maxDeclared: 20 },
		faux: [delegate, call("bash", { command: "printf ready > child-ready; exec sleep 60" })],
	});
	try {
		const ctx = context();
		const submission = await agent.submit("Hand off", "followUp");
		const ready = join(workspace(home), "child-ready");
		while ((await readFile(ready, "utf8").catch(() => undefined)) !== "ready")
			await delay(20, undefined, { signal: ctx.abortSignal });
		await agent.conversation.abort(ctx);
		assert.equal((await submission.wait(ctx)).reason, "aborted");
		const { items } = await agent.harness.commit(
			(tx) => tx.scanConversations({ ownerConversationId: agent.id }, 10),
			ctx,
		);
		assert.equal(items.length, 1);
		const child = items[0]!;
		const input = await agent.harness.commit(
			(tx) => tx.submissionByRequest(child.id, `delegate:${child.owner!.taskId}`),
			ctx,
		);
		assert.equal(input?.reason, "aborted");
		assert.deepEqual((await agent.harness.inspect(ctx)).tasks, []);
	} finally {
		await agent.close();
	}
});

test("a crash after the child answered reuses its exact ID, input, and answer", { timeout: 25_000 }, async (t) => {
	const home = await fixture(t);
	const process = fork(new URL("./delegate-crash.mts", import.meta.url), [home, task], {
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});
	let checkpoint: { child: ConversationId; submission: number; answer: number };
	try {
		const [value] = await Promise.race([
			once(process, "message", { signal: context().abortSignal }),
			once(process, "exit"),
		]);
		assert.ok(value && typeof value === "object" && "child" in value);
		checkpoint = value;
	} finally {
		if (process.exitCode === null && process.signalCode === null) {
			const stopped = once(process, "exit");
			process.kill("SIGKILL");
			await stopped;
		}
	}
	const { agent } = await createAgent({ home, tools: { maxDeclared: 20 }, faux: ["parent resumed"] });
	try {
		await agent.conversation.waitForIdle(context());
		const child = await report(agent);
		assert.equal(child.child.id, checkpoint.child);
		assert.equal(child.input.id, checkpoint.submission);
		assert.equal(child.input.answer, checkpoint.answer);
		assert.equal(child.text, "original child report");
		assert.match(JSON.stringify((await agent.entries()).at(-1)?.model), /parent resumed/);
		assert.equal((await agent.harness.commit((tx) => tx.scanConversations({}, 10), context())).items.length, 2);
	} finally {
		await agent.close();
	}
});
