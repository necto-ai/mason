import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, createAgent, ToolResultEntry } from "../../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-delegate-"));
const { agent } = await createAgent({
	home,
	faux: [
		{ call: "tool_search", arguments: { query: "delegate" } },
		{ call: "delegate", arguments: { task: "Write a greeting in hello.txt" } },
		{ call: "bash", arguments: { command: "echo 'Hello from a child!' > hello.txt && echo hello.txt" } },
		"Wrote hello.txt.",
		"The delegated task is done.",
	],
});
try {
	const submission = await agent.submit("Delegate a greeting", "followUp");
	assert.equal((await submission.wait(context)).status, "done");
	const result = (await agent.entries())
		.filter(ToolResultEntry.is)
		.flatMap((entry) => entry.model ?? [])
		.find((message) => message.role === "toolResult" && message.toolName === "delegate");
	assert.equal(result?.role, "toolResult");
	assert.deepEqual(result.content, [{ type: "text", text: "Wrote hello.txt." }]);
	const details = result.details;
	assert.ok(details && typeof details === "object" && "conversationId" in details);
	const child = await agent.harness.conversation(details.conversationId as ConversationId, context);
	assert.ok(child);
	const { items } = await child.entries({ order: "ascending" }, 20, undefined, context);
	assert.ok(items.some((entry) => ToolResultEntry.is(entry) && JSON.stringify(entry.model).includes("hello.txt")));
	console.log(`delegate: done; child conversation ${child.id} is readable`);
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
