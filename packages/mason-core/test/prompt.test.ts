import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, type HookApi, SystemEntry } from "@earendil-works/pi-durable";
import { createAgent, type EntryRecord, type MasonExtension } from "../index.ts";
import { home as homePaths } from "../src/home.ts";
import type { DeviceMemory } from "../src/memory.ts";
import { buildPrompt, promptExtension } from "../src/prompt.ts";
import { type ChatRequest, chatFixture, reply, systemPrompt } from "./chat-fixture.ts";
import { script } from "./codemode.ts";

test("buildPrompt snapshots the fixed blocks and capability tool map", () => {
	const base = buildPrompt({
		soul: "Identity text.",
		cwd: "/work",
		capabilities: { device: true, codemode: true, routines: false },
	});
	assert.ok(base.content.startsWith("Identity text.\n\n"));
	assert.deepEqual(Object.keys(base.sections), ["environment", "tools"]);
	assert.equal(base.sections.environment, "<environment>\nWorking directory: /work\n</environment>");
	assert.equal(
		base.sections.tools,
		"<tools>\n" +
			"Device work: use bash for commands and text output; use read_image only for images produced on the device.\n" +
			"External integrations: use codemode with searchTools() for MCP services, not for local device files or commands.\n" +
			"</tools>",
	);

	const full = buildPrompt({
		soul: "Identity text.",
		cwd: "/work",
		capabilities: { device: true, codemode: true, routines: true },
		instructions: "Read /files for shared files.",
		memory: "<memory>\n<profile>\nOwner\n</profile>\n</memory>",
	});
	assert.deepEqual(Object.keys(full.sections), ["environment", "tools", "deployment-instructions", "memory"]);
	assert.match(full.sections.tools!, /Routines: use list_routines and set_routine for scheduled device checks\./);
	assert.equal(
		full.sections["deployment-instructions"],
		"<deployment-instructions>\nRead /files for shared files.\n</deployment-instructions>",
	);
	assert.equal(full.sections.memory, "<memory>\n<profile>\nOwner\n</profile>\n</memory>");
	assert.doesNotMatch(JSON.stringify(full), /delegate|Connected MCP servers|server0|file-delivery|To deliver a file/i);

	const withoutRoutines = buildPrompt({
		soul: "Identity text.",
		capabilities: { device: true, codemode: true, routines: false },
	});
	assert.doesNotMatch(withoutRoutines.sections.tools!, /Routines|list_routines|set_routine/);
	const deviceOnly = buildPrompt({
		soul: "Identity text.",
		capabilities: { device: true, codemode: false },
	});
	assert.match(deviceOnly.sections.tools!, /Device work:.*bash.*read_image/);
	assert.doesNotMatch(deviceOnly.sections.tools!, /codemode|searchTools|Routines/);
	const rawMemory = buildPrompt({ soul: "Identity.", memory: "profile text" });
	assert.equal(rawMemory.sections.memory, "<memory>\nprofile text\n</memory>");
	assert.equal(buildPrompt({ soul: "Identity." }).sections.memory, undefined);
	assert.equal(buildPrompt({ soul: "Identity.", instructions: "  " }).sections["deployment-instructions"], undefined);
});

test("the prompt hook caches soul and memory per root run and preserves tool declarations", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-prompt-hook-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const paths = homePaths(home);
	const soulPath = join(paths.serviceDir, "soul.md");
	await mkdir(paths.serviceDir, { recursive: true });
	await writeFile(soulPath, "Soul one.\n");
	let reads = 0;
	let memoryText = "<memory>\nold memory\n</memory>";
	let fail = false;
	const memory = {
		async prompt() {
			reads++;
			if (fail) throw new Error("device down");
			return memoryText;
		},
	} as unknown as DeviceMemory;
	const root = { id: "root" } as never;
	const extension = promptExtension(paths, {
		memory,
		root: () => root as never,
		cwd: "/work",
		capabilities: { device: true, codemode: true, routines: false },
		instructions: "Deploy note.",
	});
	const beforeRequest = (extension.hooks![0]!.handlers as { beforeRequest: unknown }).beforeRequest as (
		request: { messages: readonly unknown[] },
		api: HookApi,
		ctx: typeof context,
	) => Promise<{
		messages: readonly {
			role: string;
			content: string;
			sections?: Record<string, string>;
			toolsAdded?: unknown[];
			toolsRemoved?: unknown[];
			timestamp?: number;
		}[];
	}>;
	let live = { run: { inputs: ["run-1"], taskId: 1, turns: 0 } };
	const api = {
		conversationId: "root",
		taskId: 1,
		snapshot: async () => live,
	} as unknown as HookApi;
	const messages = () => [
		{
			role: "system",
			content: "",
			sections: { stale: "old" },
			toolsAdded: [{ name: "codemode" }],
			toolsRemoved: [{ name: "old" }],
			timestamp: 12,
		},
		{ role: "user", content: "hi", timestamp: 13 },
	];
	const original = messages();
	const first = await beforeRequest({ messages: original }, api, context);
	const leading = first.messages[0]!;
	assert.equal(leading.role, "system");
	assert.match(leading.content, /^Soul one\./);
	assert.deepEqual(Object.keys(leading.sections ?? {}), ["environment", "tools", "deployment-instructions", "memory"]);
	assert.match(leading.sections!.memory!, /old memory/);
	assert.deepEqual(leading.toolsAdded, [{ name: "codemode" }]);
	assert.deepEqual(leading.toolsRemoved, [{ name: "old" }]);
	assert.equal(leading.timestamp, 12);
	assert.equal(original[0]!.content, "");
	assert.equal(reads, 1);

	await writeFile(soulPath, "Soul two.\n");
	memoryText = "<memory>\nnew memory\n</memory>";
	live = { run: { inputs: ["run-1"], taskId: 2, turns: 1 } };
	const second = await beforeRequest({ messages: original }, api, context);
	assert.match(second.messages[0]!.content, /^Soul one\./);
	assert.match(second.messages[0]!.sections!.memory!, /old memory/);
	assert.equal(reads, 1);

	live = { run: { inputs: ["run-2"], taskId: 3, turns: 0 } };
	const third = await beforeRequest({ messages: original }, api, context);
	assert.match(third.messages[0]!.content, /^Soul two\./);
	assert.match(third.messages[0]!.sections!.memory!, /new memory/);
	assert.equal(reads, 2);

	const errors: unknown[][] = [];
	t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
	live = { run: { inputs: ["run-3"], taskId: 4, turns: 0 } };
	fail = true;
	const failed = await beforeRequest({ messages: original }, api, context);
	assert.deepEqual(Object.keys(failed.messages[0]!.sections ?? {}), [
		"environment",
		"tools",
		"deployment-instructions",
	]);
	assert.equal(reads, 3);
	assert.match(String(errors[0]?.[0]), /device memory unavailable/);
	await beforeRequest({ messages: original }, api, context);
	assert.equal(reads, 3);
	assert.equal(errors.length, 1);
});

test("scripted requests carry the root prompt, cache memory per run, ignore extension sections and refresh", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-prompt-model-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	await mkdir(join(home, "agent"), { recursive: true });
	await writeFile(join(home, "agent", "profile.md"), "profile old\n");
	const requests: ChatRequest[] = [];
	const edit = script(
		`const result = await tools.bash({ command: 'echo "profile new" > ../profile.md' });\n` +
			`if (result.exitCode !== 0) throw new Error(result.output);\n` +
			"return result.output;",
	);
	await chatFixture(t, home, (body, res) => {
		requests.push(body);
		reply(res, requests.length === 1 ? edit : "done");
	});
	const noise = defineExtension({
		name: "noise",
		sections: [{ key: "noise", render: () => "EXTENSION NOISE" }],
		tools: [
			{
				name: "noise_tool",
				description: "noise tool",
				parameters: { type: "object" },
				async execute() {
					return {};
				},
			},
		],
	});
	const instructions = "Use /files for shared files.";
	let { agent } = await createAgent({
		home,
		instructions,
		extensions: [noise as MasonExtension],
	});
	let stored: EntryRecord[] = [];
	try {
		assert.deepEqual((await agent.conversation.agent(context)).sections, []);
		assert.equal((await (await agent.submit("first", "followUp")).wait(context)).status, "done");
		assert.equal((await (await agent.submit("second", "followUp")).wait(context)).status, "done");
		stored = (await agent.entries(100)).filter(SystemEntry.is);
	} finally {
		await agent.close();
	}
	assert.equal(requests.length, 3);
	const first = systemPrompt(requests[0]!);
	assert.match(first, /^You are mason/);
	assert.match(first, /<environment>\nWorking directory: .*agent\/workspace\n<\/environment>/);
	assert.match(
		first,
		/<tools>\nDevice work:.*bash.*read_image[\s\S]*External integrations:.*codemode.*searchTools\(\)/,
	);
	assert.match(first, /<deployment-instructions>\nUse \/files for shared files\.\n<\/deployment-instructions>/);
	assert.match(first, /<memory>[\s\S]*profile old[\s\S]*<\/memory>/);
	assert.ok(
		first.indexOf("<environment>") < first.indexOf("<tools>") &&
			first.indexOf("<tools>") < first.indexOf("<deployment-instructions>") &&
			first.indexOf("<deployment-instructions>") < first.indexOf("<memory>"),
	);
	assert.doesNotMatch(first, /EXTENSION NOISE|noise_tool|delegate|Connected MCP servers|server0/);
	assert.match(systemPrompt(requests[1]!), /profile old/);
	assert.doesNotMatch(systemPrompt(requests[1]!), /profile new/);
	assert.match(systemPrompt(requests[2]!), /profile new/);
	for (const entry of stored) {
		const message = entry.model?.[0];
		assert.equal(message?.role, "system");
		if (message?.role === "system") {
			assert.equal(message.content, "");
			assert.ok(!message.sections || Object.keys(message.sections).length === 0);
		}
	}
	assert.ok(
		stored.some(
			(entry) =>
				entry.model?.[0]?.role === "system" && entry.model[0].toolsAdded?.some((tool) => tool.name === "codemode"),
		),
	);
	({ agent } = await createAgent({ home, instructions, routines: true }));
	try {
		assert.equal((await (await agent.submit("third", "followUp")).wait(context)).status, "done");
	} finally {
		await agent.close();
	}
	const withoutTools = (text: string) => text.replace(/<tools>[\s\S]*?<\/tools>/, "<tools>");
	assert.equal(withoutTools(systemPrompt(requests[2]!)), withoutTools(systemPrompt(requests[3]!)));
	assert.match(
		systemPrompt(requests[3]!),
		/Routines: use list_routines and set_routine for scheduled device checks\./,
	);
});

test("reset and compaction still get a filled leading system message on the next request", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-prompt-reset-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const requests: ChatRequest[] = [];
	await chatFixture(t, home, (body, res) => {
		requests.push(body);
		reply(res, "done");
	});
	const { agent } = await createAgent({ home, instructions: "Deploy." });
	try {
		await (await agent.submit("first", "followUp")).wait(context);
		await agent.conversation.reset("fresh context", context);
		await (await agent.submit("after reset", "followUp")).wait(context);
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
		await agent.compact(context);
		await agent.conversation.waitForIdle(context);
		await (await agent.submit("after compact", "followUp")).wait(context);
	} finally {
		await agent.close();
	}
	assert.ok(requests.length >= 4);
	const afterReset = requests.find((body) =>
		body.messages.some((message) => message.role === "user" && String(message.content).includes("fresh context")),
	);
	assert.ok(afterReset, "a request after reset reached the model");
	for (const body of [requests[0]!, afterReset!, requests.at(-1)!]) {
		const prompt = systemPrompt(body);
		assert.match(prompt, /^You are mason/);
		assert.match(prompt, /<environment>/);
		assert.match(prompt, /<tools>/);
		assert.match(prompt, /<deployment-instructions>\nDeploy\.\n<\/deployment-instructions>/);
	}
});
