import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, createAgent, ToolResultEntry } from "../../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-delegate-"));
const report = "TL;DR: Greeting ready.\nChanged: hello.txt\nVerified: read it back\nBlockers: none";
const { agent } = await createAgent({
	home,
	faux: [
		{ call: "tool_search", arguments: { query: "delegate" } },
		{ call: "delegate", arguments: { task: "Write a greeting in hello.txt" } },
		{ call: "bash", arguments: { command: "echo 'Hello from a child!' > hello.txt && cat hello.txt" } },
		report,
		"The delegated task is done.",
	],
});
try {
	await (await agent.submit("Delegate a greeting", "followUp")).wait(context);
	const result = (await agent.entries()).filter(ToolResultEntry.is).at(-1)?.model?.[0];
	assert.equal(result?.role, "toolResult");
	assert.deepEqual(result.content, [{ type: "text", text: report }]);
	const { conversationId } = result.details as { conversationId: ConversationId };
	const child = await agent.harness.conversation(conversationId, context);
	assert.ok(child);
	assert.match(JSON.stringify((await child.context(context)).messages), /Hello from a child!/);
	assert.doesNotMatch(JSON.stringify(await agent.entries()), /Hello from a child!/);
	console.log(`delegate: done; child conversation ${child.id} is readable`);
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
