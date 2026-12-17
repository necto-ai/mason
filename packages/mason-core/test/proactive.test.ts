import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, ToolResultEntry } from "../index.ts";
import { type ChatRequest, chatFixture, reply, systemPrompt } from "./chat-fixture.ts";
import { script } from "./codemode.ts";

test("the model sees lookup, interruption and consent rules, and device tools are declared directly", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-lookup-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const requests: ChatRequest[] = [];
	await chatFixture(t, home, (body, res) => {
		requests.push(body);
		reply(
			res,
			requests.length === 1
				? script(
						'const found = await searchTools("bash");\n' +
							'if (found.some((tool) => tool.name === "bash")) throw new Error("device tool leaked into codemode");\n' +
							'return "found";',
					)
				: "Four.",
		);
	});
	const options = {
		home,
		extensions: [
			{
				name: "internal",
				tools: [
					{
						name: "internal_only",
						callers: ["tools"] as const,
						description: "internal tool",
						parameters: { type: "object" },
						async execute() {
							return {};
						},
					},
				],
			},
		],
	};
	const { agent } = await createAgent(options);
	t.after(() => agent.close());
	assert.equal((await (await agent.submit("Two plus two?", "followUp")).wait(context)).status, "done");
	const [first, second] = requests;
	const prompt = systemPrompt(first!);
	assert.match(prompt, /conversation.*API.*MCP.*browser.*allowed.*one specific question.*checked/i);
	assert.match(prompt, /routine.*reversible.*no.*text/i);
	assert.match(prompt, /material.*blocker/i);
	assert.match(prompt, /evidence.*not authorization/i);
	assert.match(prompt, /exact action.*authenticated user.*denial.*ambiguity.*quoted/i);
	assert.match(
		prompt,
		/Device work: use bash for commands and text output; use read_image only for images produced on the device/,
	);
	assert.match(
		prompt,
		/External integrations: use codemode with searchTools\(\) for MCP services, not for local device files or commands/,
	);
	assert.doesNotMatch(prompt, /internal_only|delegate|Connected MCP servers|To deliver a file|file-delivery/);
	assert.deepEqual(
		first!.tools?.map((t) => t.function.name),
		["codemode", "bash", "read_image"],
	);
	assert.deepEqual(
		second!.tools?.map((t) => t.function.name),
		["codemode", "bash", "read_image"],
	);
	const result = (await agent.entries())
		.filter(ToolResultEntry.is)
		.map((entry) => entry.model?.[0])
		.find((message) => message?.role === "toolResult" && message.toolName === "codemode");
	assert.ok(result?.role === "toolResult" && !result.isError);
	const output = result.content.at(-1);
	assert.ok(output?.type === "text");
	assert.equal(output.text, "found");
});

test(
	"an external consumer distinguishes answers, quiet wakes, FYIs, decisions and quoted approvals",
	{ timeout: 10000 },
	async () => {
		await import("../../../examples/proactive/main.mts");
	},
);
