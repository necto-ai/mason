import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, SystemEntry, ToolResultEntry } from "../index.ts";
import { script } from "./codemode.ts";

test("read_image returns an attachment, never text disguised as an image", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-image-"));
	const { agent } = await createAgent({
		home,
		storage: "memory",
		faux: [
			script('return await tools.read_image({ path: "text.png" });'),
			script('const r = await tools.read_image({ path: "image.png" }); image(r); return "ok";'),
			"done",
		],
	});
	t.after(async () => {
		await agent.close();
		await rm(home, { recursive: true, force: true });
	});
	await writeFile(join(home, "agent", "workspace", "text.png"), "not image data");
	await writeFile(
		join(home, "agent", "workspace", "image.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXZkAAAAASUVORK5CYII=",
			"base64",
		),
	);
	await (await agent.submit("Look at these images", "followUp")).wait(context);
	const [bad, ok] = (await agent.entries()).filter(ToolResultEntry.is).map((e) => e.model?.[0]);
	assert.ok(bad?.role === "toolResult" && bad.isError);
	assert.doesNotMatch(JSON.stringify(bad), /not image data/);
	assert.ok(ok?.role === "toolResult" && !ok.isError && ok.content.some((c) => c.type === "image"));
});

test("MCP tools stay discoverable without a prompt server list or schemas", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-mcp-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const mcp = Object.fromEntries(
		Array.from({ length: 10 }, (_, i) => [
			`server${i}`,
			{
				async listTools() {
					return [{ name: "lookup", description: `lookup record ${i}`, inputSchema: { type: "object" } }];
				},
				async callTool() {
					return { content: [{ type: "text" as const, text: `record from ${i}` }] };
				},
			},
		]),
	);
	const name = "mcp__server9__lookup";
	let { agent } = await createAgent({
		home,
		mcp,
		faux: [
			script(
				`const found = await searchTools(${JSON.stringify(name)}, { limit: 1 });\n` +
					`if (!found.some((t) => t.name === ${JSON.stringify(name)})) throw new Error("tool not discoverable");\n` +
					'const namespace = await describeNamespace("mcp__server9");\n' +
					'if (!namespace || namespace.tools.length !== 1) throw new Error("namespace missing");\n' +
					`return await tools[${JSON.stringify(name)}]({});`,
			),
			"found",
		],
	});
	try {
		const initial = await agent.conversation.agent(context);
		assert.deepEqual(
			initial.tools.map((t) => t.name),
			["codemode"],
		);
		assert.deepEqual(
			initial.deferred.map((t) => t.name),
			["bash", "read_image", ...Object.keys(mcp).map((s) => `mcp__${s}__lookup`), "delegate"],
		);
		await (await agent.submit("Look up the record", "followUp")).wait(context);
		const entries = await agent.entries();
		const first = entries.find(SystemEntry.is)?.model?.[0];
		assert.equal(first?.role, "system");
		if (first?.role === "system") {
			assert.equal(first.content, "");
			assert.equal(first.sections, undefined);
			assert.ok(first.toolsAdded?.some((tool) => tool.name === "codemode"));
		}
		assert.doesNotMatch(JSON.stringify(first), /server9|lookup record|Connected MCP servers|deferred tool/);
		assert.match(JSON.stringify(entries.filter(ToolResultEntry.is)), /record from 9/);
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((t) => t.name),
			["codemode"],
		);
	} finally {
		await agent.close();
	}
	({ agent } = await createAgent({ home, mcp, faux: true }));
	try {
		assert.deepEqual(
			(await agent.conversation.agent(context)).tools.map((t) => t.name),
			["codemode"],
		);
	} finally {
		await agent.close();
	}
});
