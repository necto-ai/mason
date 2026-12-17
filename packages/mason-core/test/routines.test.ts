import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import { type Agent, createAgent, type FauxStep, ToolResultEntry } from "../index.ts";

const call = (name: string, args: JsonObject): FauxStep => ({ call: name, arguments: args });
const Routine = defineDoc<{ items: { name: string; everySeconds: number; next: number }[] }>({
	kind: "mason.routines",
	scope: "session",
	version: 1,
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});

async function fixture(t: { after(fn: () => unknown): void }) {
	const home = await mkdtemp(join(tmpdir(), "mason-routines-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const routines = join(home, "agent", "routines");
	await mkdir(routines, { recursive: true });
	return { home, routines };
}
async function schedule(agent: Agent) {
	return agent.conversation.commit(
		async (tx) => (await tx.doc(Routine)).items.map((routine) => ({ ...routine })),
		context,
	);
}
async function toolResults(agent: Agent) {
	return (await agent.entries(300)).filter(ToolResultEntry.is).flatMap((entry) => {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult") return [];
		return [
			{
				name: message.toolName,
				isError: message.isError === true,
				text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
			},
		];
	});
}
async function until(check: () => Promise<boolean>, message: string, timeout = 6000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (await check()) return;
		await delay(20);
	}
	assert.fail(message);
}
const receipts = async (agent: Agent) =>
	(await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context)).items.filter(
		(e) => e.kind === "mason.event-received",
	);

test("routines are native model tools only when enabled; agent.mcp exposes no routine facade", async (t) => {
	const { home } = await fixture(t);
	const plain = await createAgent({ home, faux: true });
	try {
		const state = await plain.agent.conversation.agent(context);
		assert.deepEqual(
			state.tools.map((tool) => tool.name),
			["codemode", "bash", "read_image"],
		);
		assert.ok(!state.deferred.some((tool) => tool.name === "list_routines" || tool.name === "set_routine"));
		assert.equal((plain.agent as { mcp?: unknown }).mcp, undefined);
		assert.equal(plain.agent.eventJournal, undefined);
	} finally {
		await plain.agent.close();
	}
	const { agent } = await createAgent({
		home,
		routines: true,
		faux: [call("list_routines", {}), "Listed."],
	});
	try {
		const state = await agent.conversation.agent(context);
		assert.deepEqual(
			state.tools.map((tool) => tool.name),
			["codemode", "bash", "read_image", "list_routines", "set_routine"],
		);
		assert.ok(
			!state.callable.some((tool) => tool.name.startsWith("mcp__mason__")) &&
				!state.deferred.some((tool) => tool.name.startsWith("mcp__mason__")),
		);
		assert.equal((agent as { mcp?: unknown }).mcp, undefined);
		const submission = await agent.submit("List routines", "followUp");
		assert.equal((await submission.wait(context)).status, "done");
		assert.equal((await toolResults(agent))[0]?.text, "[]");
	} finally {
		await agent.close();
	}
});

test("set_routine validates inputs, checks the script, replaces by name and stops with zero", async (t) => {
	const { home, routines } = await fixture(t);
	await writeFile(join(routines, "job.sh"), "#!/bin/bash\n");
	const { agent } = await createAgent({
		home,
		routines: true,
		faux: [
			call("set_routine", { name: "../service", everySeconds: 1 }),
			call("set_routine", { name: "missing", everySeconds: 1 }),
			call("set_routine", { name: "job", everySeconds: -1 }),
			call("set_routine", { name: "job", everySeconds: 60 }),
			call("set_routine", { name: "job", everySeconds: 120 }),
			call("list_routines", {}),
			call("set_routine", { name: "job", everySeconds: 0 }),
			call("list_routines", {}),
			"Done.",
		],
	});
	try {
		assert.equal((await (await agent.submit("Manage routines", "followUp")).wait(context)).status, "done");
		const results = await toolResults(agent);
		assert.equal(results.length, 8);
		assert.equal(results[0]?.isError, true, "invalid name");
		assert.equal(results[1]?.isError, true, "missing script");
		assert.equal(results[2]?.isError, true, "invalid interval");
		assert.equal(results[3]?.isError, false);
		assert.equal(results[4]?.isError, false);
		const replaced = JSON.parse(results[4]!.text);
		assert.equal(replaced.length, 1);
		assert.equal(replaced[0].name, "job");
		assert.equal(replaced[0].everySeconds, 120);
		const listed = JSON.parse(results[5]!.text);
		assert.equal(listed.length, 1);
		assert.equal(listed[0].name, "job");
		assert.equal(listed[0].everySeconds, 120);
		assert.equal(typeof listed[0].next, "number");
		assert.equal(results[6]?.isError, false);
		assert.deepEqual(JSON.parse(results[7]!.text), []);
		assert.deepEqual(await schedule(agent), []);
		assert.match(await readFile(join(routines, "job.sh"), "utf8"), /#!/);
	} finally {
		await agent.close();
	}
});

test("at most 32 routines are stored, enforced in the schedule commit", { timeout: 20000 }, async (t) => {
	const { home, routines } = await fixture(t);
	await Promise.all(
		Array.from({ length: 33 }, (_, i) => writeFile(join(routines, `r${i}.sh`), "#!/bin/bash\n", { flag: "wx" })),
	);
	const { agent } = await createAgent({
		home,
		routines: true,
		faux: [
			...Array.from({ length: 33 }, (_, i) => call("set_routine", { name: `r${i}`, everySeconds: 60 })),
			"Done.",
		],
	});
	try {
		assert.equal((await (await agent.submit("Add many routines", "followUp")).wait(context)).status, "done");
		const results = (await toolResults(agent)).filter((result) => result.name === "set_routine");
		assert.equal(results.length, 33);
		assert.ok(results.slice(0, 32).every((result) => !result.isError));
		assert.equal(results[32]?.isError, true);
		assert.match(results[32]!.text, /At most 32 routines/);
		const items = await schedule(agent);
		assert.equal(items.length, 32);
		assert.equal(items.at(-1)?.name, "r31");
	} finally {
		await agent.close();
	}
});

test(
	"routines run immediately, repeat at their interval, persist across reopen and stop with zero",
	{ timeout: 15000 },
	async (t) => {
		const { home, routines } = await fixture(t);
		await writeFile(
			join(routines, "tick.sh"),
			'#!/bin/bash\nprintf \'%s %s\\n\' "$0" "$1" >> ../runs.log\necho "{\\"id\\":\\"tick-$1\\",\\"kind\\":\\"tick\\",\\"summary\\":\\"Tick at $1\\"}"\n',
		);
		const log = join(home, "agent", "runs.log");
		const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
		let { agent } = await createAgent({
			home,
			routines: true,
			faux: [
				call("set_routine", { name: "tick", everySeconds: 2 }),
				"Watching.",
				...Array.from({ length: 20 }, () => "ok"),
			],
		});
		try {
			assert.equal((await (await agent.submit("Start ticking", "followUp")).wait(context)).status, "done");
			await until(async () => (await lines()).length >= 2, "routine did not fire twice");
			const [first, second] = await lines();
			const [firstName, firstDue] = first!.split(" ");
			const [, secondDue] = second!.split(" ");
			assert.equal(firstName, "tick");
			assert.ok(Number.isSafeInteger(Number(firstDue)));
			const spacing = Number(secondDue) - Number(firstDue);
			assert.ok(spacing >= 1900 && spacing <= 5000, `unexpected interval ${spacing}`);
			await until(async () => (await receipts(agent)).length >= 2, "routine events were not recorded");
		} finally {
			await agent.close();
		}
		({ agent } = await createAgent({
			home,
			routines: true,
			faux: [call("set_routine", { name: "tick", everySeconds: 0 }), "Stopped.", "ok", "ok"],
		}));
		try {
			assert.equal((await (await agent.submit("Stop ticking", "followUp")).wait(context)).status, "done");
			await agent.conversation.waitForIdle(context);
			assert.deepEqual(await schedule(agent), []);
			const stopped = (await lines()).length;
			await delay(2500);
			assert.equal((await lines()).length, stopped);
		} finally {
			await agent.close();
		}
	},
);

test(
	"a failed routine emits one safe failure receipt, backs off at least 60s and does not duplicate across reopen",
	{ timeout: 15000 },
	async (t) => {
		const { home, routines } = await fixture(t);
		await writeFile(join(routines, "broken.sh"), "#!/bin/sh\necho SECRET_STDERR >&2\nexit 7\n");
		let { agent } = await createAgent({
			home,
			routines: true,
			faux: [call("set_routine", { name: "broken", everySeconds: 1 }), "Ready.", "ok", "ok"],
		});
		let failureAt = 0;
		try {
			assert.equal(
				(await (await agent.submit("Watch with a broken script", "followUp")).wait(context)).status,
				"done",
			);
			await until(async () => (await receipts(agent)).length === 1, "failure receipt missing");
			const receipt = (await receipts(agent))[0]!;
			const data = receipt.data as { id: string; kind: string; summary: string; at: number };
			failureAt = data.at;
			assert.match(data.id, /^broken:failure:\d+$/);
			assert.equal(data.kind, "routine.failure");
			assert.equal(data.summary, "Exited with status 7");
			assert.doesNotMatch(JSON.stringify(await receipts(agent)), /SECRET_STDERR/);
			assert.doesNotMatch(JSON.stringify(await agent.entries(100)), /SECRET_STDERR/);
		} finally {
			await agent.close();
		}
		({ agent } = await createAgent({ home, routines: true, faux: true }));
		try {
			await delay(300);
			assert.equal((await receipts(agent)).length, 1);
			await until(async () => {
				const item = (await schedule(agent)).find((routine) => routine.name === "broken");
				return item !== undefined && item.next - failureAt >= 59_000;
			}, "failed routine did not back off");
			assert.equal((await receipts(agent)).length, 1);
		} finally {
			await agent.close();
		}
	},
);

test(
	"invalid output and a missing script at firing each produce one safe failure event",
	{ timeout: 15000 },
	async (t) => {
		const { home, routines } = await fixture(t);
		await writeFile(join(routines, "bad-json.sh"), "echo 'not json SECRET'\n");
		await writeFile(join(routines, "large.sh"), "python3 -c 'print(\"x\" * 9000)'\n");
		await writeFile(join(routines, "vanish.sh"), "rm -f ../routines/vanish.sh\n");
		const { agent } = await createAgent({
			home,
			routines: true,
			faux: [
				call("set_routine", { name: "bad-json", everySeconds: 1 }),
				call("set_routine", { name: "large", everySeconds: 1 }),
				call("set_routine", { name: "vanish", everySeconds: 1 }),
				"Ready.",
				...Array.from({ length: 20 }, () => "ok"),
			],
		});
		try {
			assert.equal((await (await agent.submit("Start failing routines", "followUp")).wait(context)).status, "done");
			await until(async () => (await receipts(agent)).length >= 3, "failure events missing", 5000);
			const data = (await receipts(agent)).map(
				(entry) => entry.data as { id: string; kind: string; summary: string },
			);
			const byName = (name: string) => data.find((event) => event.id.startsWith(`${name}:failure:`));
			assert.equal(byName("bad-json")?.kind, "routine.failure");
			assert.equal(byName("bad-json")?.summary, "Printed output that was not a JSON event");
			assert.equal(byName("large")?.summary, "Printed more than 8192 bytes of output");
			assert.equal(byName("vanish")?.summary, "Script is missing");
			assert.doesNotMatch(JSON.stringify(await receipts(agent)), /SECRET/);
		} finally {
			await agent.close();
		}
	},
);
