import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { McpClient } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { createAgent, serveMason, ToolResultEntry } from "../index.ts";
import { bash } from "./codemode.ts";

test(
	"an opt-in device watcher survives restart and routes its event through the journal once",
	{ timeout: 12000 },
	async (t) => {
		const home = await mkdtemp(join(tmpdir(), "mason-watch-"));
		t.after(() => rm(home, { recursive: true, force: true }));
		const plain = await createAgent({ home, faux: true });
		const plainAgent = await plain.agent.conversation.agent(context);
		assert.ok(!plainAgent.tools.some((t) => t.name === "list_routines" || t.name === "set_routine"));
		assert.ok(!plainAgent.deferred.some((t) => t.name.startsWith("mcp__mason__")));
		await plain.agent.close();
		const options = { home, routines: true };
		let { agent } = await createAgent({
			...options,
			faux: [
				bash(`mkdir -p ../routines && cat > ../routines/invoices.sh <<'SCRIPT'
if test -f paid; then echo '{"id":"paid-1","kind":"invoice","summary":"Invoice paid"}'; fi
SCRIPT`),
				{ call: "set_routine", arguments: { name: "invoices", everySeconds: 1 } },
				"Ready.",
			],
		});
		const initial = await agent.conversation.agent(context);
		assert.ok(initial.tools.some((t) => t.name === "list_routines"));
		assert.ok(initial.tools.some((t) => t.name === "set_routine"));
		assert.ok(!initial.deferred.some((t) => t.name.startsWith("mcp__mason__")));
		try {
			await (await agent.submit("Watch for paid invoices", "followUp")).wait(context);
			assert.match(JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1)), /invoices/);
			assert.equal(
				(await agent.mcp!.callTool("set_routine", { name: "../service", everySeconds: 1 })).isError,
				true,
			);
		} finally {
			await agent.close();
		}
		({ agent } = await createAgent({
			...options,
			faux: [bash("touch paid"), "Paid.", "Noted."],
		}));
		try {
			await (await agent.submit("Mark it paid", "followUp")).wait(context);
			await t.waitFor(
				async () =>
					assert.match(
						JSON.stringify((await agent.entries()).filter((e) => e.kind === "mason.service-events")),
						/Invoice paid/,
					),
				{ timeout: 5000 },
			);
			const stopped = await agent.mcp!.callTool("set_routine", { name: "invoices", everySeconds: 0 });
			assert.ok(!stopped.isError);
			assert.doesNotMatch(JSON.stringify(await agent.mcp!.callTool("list_routines")), /invoices/);
			assert.match(await readFile(join(home, "agent", "routines", "invoices.sh"), "utf8"), /Invoice paid/);
			const journal = await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context);
			assert.equal(journal.items.filter((e) => e.kind === "mason.event-received").length, 1);
		} finally {
			await agent.close();
		}
	},
);

test("Pi can connect to the Mason MCP without access to the agent's other tools", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-mcp-"));
	const { agent } = await createAgent({ home, routines: true, faux: true });
	const client = new McpClient({ name: "fixture", version: "1" });
	t.after(async () => {
		await client.close();
		await agent.close();
		await rm(home, { recursive: true, force: true });
	});
	const pair = createInMemoryTransportPair();
	await serveMason(agent.mcp!, pair.server);
	await client.connect(pair.client);
	assert.deepEqual(
		(await client.listTools()).map((tool) => tool.name),
		["list_routines", "set_routine"],
	);
	assert.deepEqual((await client.callTool("list_routines")).content, [{ type: "text", text: "[]" }]);
	assert.equal((await client.callTool("bash", { command: "pwd" })).isError, true);
});

test("a failed routine emits one safe failure receipt across reopen", { timeout: 12000 }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-routine-failed-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const options = { home, routines: true };
	let { agent } = await createAgent({
		...options,
		faux: [
			bash(
				"mkdir -p ../routines && printf '#!/bin/sh\\necho SECRET_STDERR >&2\\nexit 7\\n' > ../routines/broken.sh",
			),
			{ call: "set_routine", arguments: { name: "broken", everySeconds: 1 } },
			"Ready.",
		],
	});
	try {
		await (await agent.submit("Watch with a broken script", "followUp")).wait(context);
		await t.waitFor(
			async () => {
				const same = await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context);
				assert.equal(same.items.filter((e) => e.kind === "mason.event-received").length, 1);
			},
			{ timeout: 5000 },
		);
		const journal = await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context);
		const receipt = journal.items.find((e) => e.kind === "mason.event-received")!;
		assert.match(JSON.stringify(receipt.data), /"id":"broken:failure:\d+"/);
		assert.match(JSON.stringify(receipt.data), /"kind":"routine.failure"/);
		assert.match(JSON.stringify(receipt.data), /"summary":"Exited with status 7"/);
		assert.doesNotMatch(JSON.stringify(journal.items), /SECRET_STDERR/);
		await agent.mcp!.callTool("set_routine", { name: "broken", everySeconds: 0 });
	} finally {
		await agent.close();
	}
	({ agent } = await createAgent({ ...options, faux: true }));
	try {
		await delay(300);
		const journal = await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context);
		assert.equal(journal.items.filter((e) => e.kind === "mason.event-received").length, 1);
	} finally {
		await agent.close();
	}
});
