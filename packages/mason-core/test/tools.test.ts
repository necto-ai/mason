import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { obj, str } from "@earendil-works/pi-schema";
import { createAgent, ToolResultEntry } from "../index.ts";
import { script } from "./codemode.ts";

async function homeFor(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "mason-tools-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	return home;
}

const greeter = defineExtension({
	name: "greeter",
	tools: [
		defineTool({
			name: "greet",
			description: "Greet someone by name.",
			parameters: obj({ name: str() }),
			async execute({ name }) {
				return { output: [{ type: "text", text: `Hello, ${name}!` }] };
			},
		}),
	],
});

test("a fresh conversation declares codemode and device tools directly", async (t) => {
	const home = await homeFor(t);
	const { agent } = await createAgent({
		home,
		storage: "memory",
		faux: [
			{ call: "bash", arguments: { command: "echo direct" } },
			"done",
			script(
				'const found = await searchTools("bash");\n' +
					'if (found.some((tool) => tool.name === "bash")) throw new Error("device tool leaked into codemode");\n' +
					'return "clean";',
			),
			"checked",
		],
	});
	try {
		const initial = await agent.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name),
			["codemode", "bash", "read_image"],
		);
		assert.ok(!initial.deferred.some((tool) => tool.name === "bash" || tool.name === "read_image"));
		assert.equal((await (await agent.submit("Run bash directly", "followUp")).wait(context)).status, "done");
		assert.match(JSON.stringify((await agent.entries()).filter(ToolResultEntry.is)), /direct/);
		assert.equal((await (await agent.submit("Check codemode catalog", "followUp")).wait(context)).status, "done");
		assert.match(JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1)), /clean/);
	} finally {
		await agent.close();
	}
});

test("codemode searches and calls integration tools but not device or routine tools", async (t) => {
	const home = await homeFor(t);
	const mcp = {
		calendar: {
			async listTools() {
				return [{ name: "lookup", description: "Look up a calendar record", inputSchema: { type: "object" } }];
			},
			async callTool() {
				return { content: [{ type: "text" as const, text: "room B" }] };
			},
		},
	};
	const code = [
		'const calendar = await searchTools("lookup");',
		'if (!calendar.some((tool) => tool.name === "mcp__calendar__lookup")) throw new Error("MCP tool missing");',
		'const greet = await searchTools("greet");',
		'if (!greet.some((tool) => tool.name === "greet")) throw new Error("extension tool missing");',
		'for (const name of ["bash", "read_image", "list_routines", "set_routine"]) {',
		"  const found = await searchTools(name);",
		'  if (found.some((tool) => tool.name === name)) throw new Error(name + " leaked into codemode");',
		"}",
		'return (await tools.mcp__calendar__lookup({})) + " | " + (await tools.greet({ name: "Mason" }));',
	].join("\n");
	const { agent } = await createAgent({
		home,
		storage: "memory",
		routines: true,
		mcp,
		extensions: [greeter],
		faux: [script(code), "done"],
	});
	try {
		const initial = await agent.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name).sort(),
			["bash", "codemode", "list_routines", "read_image", "set_routine"].sort(),
		);
		assert.ok(!initial.deferred.some((tool) => tool.name.startsWith("mcp__mason__")));
		assert.equal((await (await agent.submit("Use integrations", "followUp")).wait(context)).status, "done");
		const result = (await agent.entries()).filter(ToolResultEntry.is).at(-1);
		assert.match(JSON.stringify(result), /room B \| Hello, Mason!/);
	} finally {
		await agent.close();
	}
});

test("an embedder can opt into tool_search for deferred integration tools", async (t) => {
	const home = await homeFor(t);
	const search = createToolSearchExtension();
	const { agent } = await createAgent({
		home,
		extensions: [greeter, search],
		faux: [{ call: "tool_search", arguments: { query: "greet", limit: 1 } }, "done"],
	});
	try {
		const initial = await agent.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name),
			["codemode", "bash", "read_image", "tool_search"],
		);
		assert.ok(initial.deferred.some((tool) => tool.name === "greet"));
		assert.equal((await (await agent.submit("Load greet", "followUp")).wait(context)).status, "done");
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "bash", "read_image", "tool_search", "greet"],
		);
	} finally {
		await agent.close();
	}
	const { agent: optedIn } = await createAgent({ home, extensions: [greeter, search], faux: true });
	try {
		assert.deepEqual(
			(await optedIn.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "bash", "read_image", "tool_search", "greet"],
		);
	} finally {
		await optedIn.close();
	}
	const { agent: reopened } = await createAgent({ home, extensions: [greeter], faux: true });
	try {
		assert.deepEqual(
			(await reopened.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "bash", "read_image"],
		);
	} finally {
		await reopened.close();
	}
});

test("an unrelated model-only extension stays deferred and does not preserve loaded tools on reopen", async (t) => {
	const home = await homeFor(t);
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
			["codemode", "bash", "read_image"],
		);
		assert.ok(initial.deferred.some((tool) => tool.name === "ping"));
	} finally {
		await fresh.close();
	}
	const { agent: loaded } = await createAgent({
		home,
		storage: "memory",
		extensions: [unrelated, createToolSearchExtension()],
		faux: [{ call: "tool_search", arguments: { query: "ping", limit: 1 } }, "done"],
	});
	try {
		assert.equal((await (await loaded.submit("Load ping", "followUp")).wait(context)).status, "done");
	} finally {
		await loaded.close();
	}
	const { agent: reopened } = await createAgent({ home, extensions: [unrelated], faux: true });
	try {
		assert.deepEqual(
			(await reopened.conversation.agent(context)).tools.map((tool) => tool.name),
			["codemode", "bash", "read_image"],
		);
	} finally {
		await reopened.close();
	}
});
