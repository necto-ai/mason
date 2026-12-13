import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent } from "../index.ts";
import { type ChatRequest, chatFixture, reply, systemPrompt } from "./chat-fixture.ts";

test("the model sees lookup, interruption and consent rules, and only the remaining discoverable count", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-lookup-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const requests: ChatRequest[] = [];
	await chatFixture(t, home, (body, res) => {
		requests.push(body);
		reply(res, requests.length === 1 ? { call: "tool_search", arguments: { query: "delegate" } } : "Four.");
	});
	const { agent } = await createAgent({
		home,
		extensions: [
			{
				name: "internal",
				tools: [
					{
						name: "internal_only",
						callers: ["tools"],
						description: "internal tool",
						parameters: { type: "object" },
						async execute() {
							return {};
						},
					},
				],
			},
		],
	});
	t.after(() => agent.close());
	assert.equal((await (await agent.submit("Two plus two?", "followUp")).wait(context)).status, "done");
	const [first, second] = requests;
	const prompt = systemPrompt(first!);
	assert.match(prompt, /conversation.*API.*MCP.*browser.*allowed.*one specific question.*checked/i);
	assert.match(prompt, /routine.*reversible.*no.*text/i);
	assert.match(prompt, /material.*blocker/i);
	assert.match(prompt, /evidence.*not authorization/i);
	assert.match(prompt, /exact action.*authenticated user.*denial.*ambiguity.*quoted/i);
	assert.match(prompt, /1 deferred tool\b/);
	assert.doesNotMatch(prompt, /internal_only/);
	assert.deepEqual(
		first!.tools?.map((t) => t.function.name),
		["bash", "read_image", "tool_search"],
	);
	assert.doesNotMatch(systemPrompt(second!), /\d+ deferred tool/);
	assert.equal(second!.tools?.at(-1)?.function.name, "delegate");
});

test(
	"an external consumer distinguishes answers, quiet wakes, FYIs, decisions and quoted approvals",
	{ timeout: 10000 },
	async () => {
		await import("../../../examples/proactive/main.mts");
	},
);
