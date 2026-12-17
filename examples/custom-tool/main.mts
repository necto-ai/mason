import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { createAgent, ToolResultEntry } from "../../packages/mason-core/index.ts";

const greet = defineTool({
	name: "greet",
	description: "Greet someone by name.",
	parameters: obj({ name: str() }),
	execute: async ({ name }) => ({ output: [{ type: "text", text: `Hello, ${name}!` }] }),
});
const extension = defineExtension({ name: "greeter", tools: [greet] });
const home = await mkdtemp(join(tmpdir(), "mason-tool-"));
try {
	const { agent } = await createAgent({
		home,
		faux: [
			{
				call: "codemode",
				arguments: {
					code: `const found = await searchTools("greet");
if (!found.some((tool) => tool.name === "greet")) throw new Error("greet was not discoverable");
return await tools.greet({ name: "Mason" });`,
				},
			},
			"Greeting delivered.",
		],
		storage: "memory",
		extensions: [extension],
		instructions: "Greetings are an optional deployment integration.",
	});
	try {
		const initial = await agent.conversation.agent(BACKGROUND_CONTEXT);
		assert.deepEqual(
			initial.tools.map((tool) => tool.name),
			["codemode", "bash", "read_image"],
		);
		const submission = await agent.submit("Greet Mason.", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		const result = (await agent.entries()).filter(ToolResultEntry.is).at(-1);
		assert.match(JSON.stringify(result ?? null), /Hello, Mason!/);
		console.log("greet returned: Hello, Mason!");
	} finally {
		await agent.close();
	}
} finally {
	await rm(home, { recursive: true, force: true });
}
