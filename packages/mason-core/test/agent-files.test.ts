import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { type AgentOptions, createAgent, loadHomeConfig, type MasonExtension } from "../index.ts";

const filler = (name: string, description: string) => defineTool({
	name, description, parameters: obj({}), execute: async () => ({ output: [] }),
});

test("extension opt-ins add to the budget and search loads other tools", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-tools-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const extensions = [{
		name: "extra",
		visibleTools: ["pinned", "script_only", "hidden"],
		tools: [
			{ ...filler("script_only", "A tool for other tools, not the model."), callers: ["tools"] },
			{ ...filler("hidden", "An explicitly deferred tool."), deferred: true },
			filler("pinned", "A tool declared at startup."),
			filler("archive", "Archives expired test records."),
		],
	} satisfies MasonExtension];
	const options = { home, extensions, storage: "memory" } as const;
	const names = async (config: AgentOptions) => {
		const { agent } = await createAgent({ ...options, ...config, faux: true });
		try {
			const before = await agent.conversation.agent(context);
			assert.ok(before.deferred.some((tool) => tool.name === "hidden"));
			return before.tools.map((tool) => tool.name);
		} finally {
			await agent.close();
		}
	};
	assert.deepEqual(await names({}), ["tool_search", "codemode", "pinned"]);
	assert.equal((await names({ tools: { maxDeclared: 20 } })).length, 9);
	assert.deepEqual(await names({ tools: { maxDeclared: 1 } }), ["tool_search", "pinned"]);

	const settings = join(home, "service", "settings.json");
	await writeFile(settings, JSON.stringify({ tools: { maxDeclared: 1 } }));
	const { agent } = await createAgent({
		...options,
		...(await loadHomeConfig(home)),
		storage: "sqlite",
		faux: [{ call: "tool_search", arguments: { query: "archive", limit: 1 } }, "loaded"],
	});
	try {
		await writeFile(settings, JSON.stringify({ tools: { maxDeclared: 2 } }));
		assert.deepEqual((await agent.conversation.agent(context)).tools.map((tool) => tool.name), ["tool_search", "pinned"]);
		assert.equal((await (await agent.submit("find the archive tool", "followUp")).wait(context)).status, "done");
		assert.deepEqual((await agent.conversation.agent(context)).tools.map((tool) => tool.name), ["tool_search", "pinned", "archive"]);
	} finally {
		await agent.close();
	}
	const { agent: reopened } = await createAgent({ ...(await loadHomeConfig(home)), extensions, faux: true });
	try {
		assert.deepEqual((await reopened.conversation.agent(context)).tools.map((tool) => tool.name), ["tool_search", "codemode", "pinned", "archive"]);
	} finally {
		await reopened.close();
	}
});
