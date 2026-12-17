import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { obj } from "@earendil-works/pi-schema";
import { createAgent, ToolResultEntry } from "../index.ts";
import { script } from "./codemode.ts";

test("default discovery declares codemode only and calls deferred tools from a script without loading", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-codemode-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const faux = [
		script(
			'const found = await searchTools("bash");\n' +
				'if (!found.some((tool) => tool.name === "bash")) throw new Error("bash not found");\n' +
				'return (await tools.bash({ command: "echo discovered" })).output;',
		),
		"done",
	];
	const { agent } = await createAgent({ home, storage: "memory", faux });
	try {
		const initial = await agent.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name),
			["codemode"],
		);
		assert.deepEqual(
			initial.deferred.map((tool) => tool.name),
			["bash", "read_image", "delegate"],
		);
		assert.equal((await (await agent.submit("Discover", "followUp")).wait(context)).status, "done");
		assert.match(JSON.stringify((await agent.entries()).filter(ToolResultEntry.is)), /discovered/);
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode"],
		);
	} finally {
		await agent.close();
	}
});

test("an embedder can opt into tool_search through extensions", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-tool-search-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const { agent } = await createAgent({
		home,
		storage: "memory",
		extensions: [createToolSearchExtension()],
		faux: [{ call: "tool_search", arguments: { query: "bash", limit: 1 } }, "done"],
	});
	try {
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "tool_search"],
		);
		assert.equal((await (await agent.submit("Load bash", "followUp")).wait(context)).status, "done");
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "tool_search", "bash"],
		);
	} finally {
		await agent.close();
	}
});

test("a default reopen drops tools loaded through an opt-in tool_search", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-tool-search-reopen-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const { agent } = await createAgent({
		home,
		extensions: [createToolSearchExtension()],
		faux: [{ call: "tool_search", arguments: { query: "bash", limit: 1 } }, "done"],
	});
	try {
		assert.equal((await (await agent.submit("Load bash", "followUp")).wait(context)).status, "done");
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "tool_search", "bash"],
		);
	} finally {
		await agent.close();
	}
	const { agent: optedIn } = await createAgent({
		home,
		extensions: [createToolSearchExtension()],
		faux: true,
	});
	try {
		assert.deepEqual(
			(await optedIn.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "tool_search", "bash"],
		);
	} finally {
		await optedIn.close();
	}
	const { agent: reopened } = await createAgent({ home, faux: true });
	try {
		assert.deepEqual(
			(await reopened.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode"],
		);
	} finally {
		await reopened.close();
	}
});

test("an unrelated model-only extension stays deferred and does not preserve loaded tools on reopen", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-model-only-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const unrelated = defineExtension({
		name: "unrelated",
		tools: [
			defineTool({
				name: "ping",
				description: "Model-only test tool",
				parameters: obj({}),
				callers: ["model"],
				async execute() {
					return {};
				},
			}),
		],
	});
	const { agent: fresh } = await createAgent({ home, storage: "memory", extensions: [unrelated], faux: true });
	try {
		const initial = await fresh.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name),
			["codemode"],
		);
		assert.ok(initial.deferred.some((tool) => tool.name === "ping"));
	} finally {
		await fresh.close();
	}
	const { agent: loaded } = await createAgent({
		home,
		extensions: [createToolSearchExtension()],
		faux: [{ call: "tool_search", arguments: { query: "bash", limit: 1 } }, "done"],
	});
	try {
		assert.equal((await (await loaded.submit("Load bash", "followUp")).wait(context)).status, "done");
	} finally {
		await loaded.close();
	}
	const { agent: reopened } = await createAgent({ home, extensions: [unrelated], faux: true });
	try {
		assert.deepEqual(
			(await reopened.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode"],
		);
	} finally {
		await reopened.close();
	}
});
