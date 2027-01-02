import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createAgent, createComputerSession, createHelper, ToolResultEntry } from "../index.ts";

const response = (data: unknown) => JSON.stringify({ ok: true, data });
const windows = response([{ id: "web", title: "Shop", is_focused: true, app_name: "chromium" }]);
const native = response({
	tree: {
		role: "window",
		name: "Support",
		children: [
			{ role: "cell", ref_id: "@s:e2", name: "Invoice" },
			{ role: "button", ref_id: "@s:e3", name: "Hidden", states: ["hidden"] },
			{ role: "textfield", ref_id: "@s:e4", value: "private", states: ["protected"] },
		],
	},
});
test("public helper offers only direct tools and follows Chromium into a native window", async () => {
	const home = await mkdtemp(join(tmpdir(), "computer-"));
	const requests: string[][] = [];
	const answers = [
		windows,
		JSON.stringify({ success: true, data: { snapshot: "button Open [ref=e7]", refs: { e7: { role: "button" } } } }),
		windows,
		JSON.stringify({ success: true }),
		response([{ id: "native", title: "Support", is_focused: true, app_name: "gtk" }]),
		native,
	];
	const session = createComputerSession({
		cdp: 9222,
		async run(args) {
			requests.push([...args]);
			return answers.shift()!;
		},
	});
	const agent = await createHelper(
		{
			home,
			faux: [
				{ call: "computer", arguments: { actions: [] } },
				{ call: "computer", arguments: { actions: ["click #1"] } },
				"Opened",
			],
		},
		[session.tool],
		"Inspect the screen.",
	);
	try {
		const state = await agent.conversation.agent(ctx);
		assert.deepEqual(
			state.tools.map((t) => t.name),
			["computer"],
		);
		assert.deepEqual(state.callable, []);
		assert.deepEqual(state.deferred, []);
		assert.deepEqual(
			state.extensions.map((e) => e.name),
			["helper"],
		);
		assert.equal(state.maxTurns, 20);
		assert.ok(state.instructions?.endsWith("Inspect the screen."));
		const sub = await agent.submit("Inspect", "followUp");
		assert.equal((await sub.wait(ctx)).status, "done");
		const results = JSON.stringify((await agent.entries()).filter(ToolResultEntry.is));
		assert.match(results, /Invoice/);
		assert.doesNotMatch(results, /private|Hidden/);
		assert.deepEqual(requests[3], ["agent-browser", "--cdp", "9222", "--json", "click", "@e7"]);
		assert.equal(requests[5][0], "agent-desktop");
	} finally {
		await agent.close();
		await rm(home, { recursive: true, force: true });
	}
});
test("reject nested-only tools and invalid CDP ports", async () => {
	const { tool } = createComputerSession({ run: async () => "" });
	await assert.rejects(createHelper({ faux: true }, [{ ...tool, callers: ["tools"] }], "test"), /direct model/);
	assert.throws(() => createComputerSession({ run: async () => "", cdp: 0 }), RangeError);
});
test("expired refs, cancellation, bounded batches, GTK selection and no automatic retry after uncertain delivery", async () => {
	const writes: string[][] = [];
	const { actions } = createComputerSession({
		async run(argv) {
			if (argv.includes("list-windows")) return windows;
			if (argv.includes("snapshot")) return native;
			writes.push([...argv]);
			throw Error("transport private diagnostic");
		},
	});
	await actions([]);
	await actions([]);
	assert.match(await actions(["click #1"]), /Stopped/);
	assert.equal(writes.length, 0);
	assert.match(await actions(Array(5).fill("click #5")), /four/);
	const ctrl = new AbortController();
	ctrl.abort();
	await assert.rejects(actions(["click #5"], ctrl.signal), { name: "AbortError" });
	assert.equal(writes.length, 0);
	const next = await actions([]);
	const ref = next.match(/#\d+ cell/)![0].split(" ")[0];
	const result = await actions([`click ${ref}`]);
	assert.match(result, /Stopped/);
	assert.doesNotMatch(result, /private/);
	assert.deepEqual(writes, [["agent-desktop", "--headed", "click", "@s:e2"]]);
});

test("focus changes invalidate clicks, titles and credential lines stay out of observations", async () => {
	const windows = (id: string) => response([{ id, title: "Secret: private", app_name: "chromium", is_focused: true }]);
	let id = "first";
	const calls: string[][] = [];
	const { actions } = createComputerSession({
		cdp: 9222,
		async run(args) {
			calls.push([...args]);
			if (args.includes("list-windows")) return windows(id);
			return JSON.stringify({
				success: true,
				data: {
					snapshot: 'textbox "Password" value=private [ref=e1]\nbutton Continue [ref=e2]',
					refs: { e1: { role: "textbox" }, e2: { role: "button" } },
				},
			});
		},
	});
	assert.doesNotMatch(await actions([]), /private/);
	id = "second";
	assert.match(await actions(["click #2"]), /Stopped/);
	assert.equal(
		calls.some((args) => args.includes("click")),
		false,
	);
});
test("find reaches content outside the first bounded observation and serializes a private display", async () => {
	const { actions } = createComputerSession({
		cdp: 9222,
		async run(args) {
			if (args.includes("list-windows")) return windows;
			return JSON.stringify({ success: true, data: { snapshot: `${"long line\n".repeat(900)}needle` } });
		},
	});
	const first = actions([]);
	assert.match(await actions([]), /Wait/);
	const screen = await first;
	assert.ok(screen.length < 4500);
	assert.match(screen, /truncated/);
	assert.match(await actions(["find needle"]), /needle/);
});

test("do not target an unidentified window or reuse references from a rejected batch", async () => {
	let identified = false;
	const writes: string[][] = [];
	const { actions } = createComputerSession({
		async run(argv) {
			if (argv.includes("list-windows"))
				return identified ? windows : response([{ title: "Unknown", is_focused: true }]);
			if (argv.includes("snapshot")) return native;
			writes.push([...argv]);
			return response({});
		},
	});
	assert.match(await actions([]), /No identifiable/);
	assert.match(await actions(["click #1"]), /Stopped/);
	identified = true;
	assert.match(await actions(["observe"]), /#1 cell/);
	assert.match(await actions(["x".repeat(1001)]), /Observe again/);
	assert.match(await actions(["click #1"]), /Stopped/);
	assert.equal(writes.length, 0);
});

test("failed reads distinguish uncertain writes, and redacted or offscreen descendants are not actionable", async () => {
	let count = 0;
	const { actions } = createComputerSession({
		async run(argv) {
			if (argv.includes("list-windows")) return windows;
			if (!argv.includes("snapshot")) return response({});
			if (count++ !== 1) throw Error("offline");
			return response({
				tree: {
					role: "window",
					children: [
						{
							role: "group",
							states: ["offscreen"],
							children: [{ role: "webarea", name: "private", ref_id: "@s:e8" }],
						},
						{ role: "text", name: "Recovery code", value: "\nprivate", ref_id: "@s:e5" },
						{ role: "button", name: "Submit", ref_id: "@s:e9" },
					],
				},
			});
		},
	});
	assert.doesNotMatch(await actions([]), /Delivery unknown/);
	const screen = await actions(["observe"]);
	assert.doesNotMatch(screen, /private/);
	assert.match(screen, /#1 button Submit/);
	assert.match(await actions(["click #1"]), /Delivery unknown/);
});

test("a bounded page reader includes navigation at both ends and find recovers omitted controls", async () => {
	const refs = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`e${i + 1}`, { role: "link" }]));
	const snapshot = Array.from({ length: 50 }, (_, i) => `- link "Item ${i + 1}" [ref=e${i + 1}]`)
		.join("\n")
		.replace("Item 29", "Next ");
	const writes: string[][] = [];
	let reads = 0;
	const { actions } = createComputerSession({
		cdp: 9222,
		pageText: async () => {
			reads++;
			return `PIN: private\n${"x".repeat(9000)}`;
		},
		async run(argv) {
			if (argv.includes("list-windows")) return windows;
			if (argv.includes("snapshot")) return JSON.stringify({ success: true, data: { snapshot, refs } });
			writes.push([...argv]);
			return JSON.stringify({ success: true });
		},
	});
	const screen = await actions([]);
	assert.ok(screen.length < 8100);
	assert.match(screen, /truncated/);
	assert.match(screen, /Item 50/);
	assert.match(screen, /Next " #29/);
	assert.doesNotMatch(screen, /private|Item 21/);
	await actions(["click #21"]);
	assert.equal(writes.length, 0);
	const found = await actions(["find Item 21"]);
	assert.match(found, /Item 21/);
	assert.equal(reads, 2);
	await actions(["click 29"]);
	assert.equal(writes.length, 0);
	const link = (await actions(["find Next"])).match(/Next " #(\d+)/)![1];
	await actions([`click ${link}`]);
	assert.deepEqual(
		writes.map((r) => r.at(-1)),
		["@e29"],
	);
});

test("durable computer profile shares targets, gates nested calls and expires input on handback", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "computer-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	let revision = 0,
		permitted = true,
		calls = 0;
	const writes: string[][] = [];
	const computer = {
		cdp: 9222,
		revision: () => revision,
		async guard<T>(fn: () => Promise<T>) {
			if (!permitted) throw Error("Control held");
			calls++;
			return fn();
		},
		async run(argv: readonly string[]) {
			if (argv.includes("list-windows")) return windows;
			if (argv.includes("snapshot"))
				return JSON.stringify({
					success: true,
					data: { snapshot: "button Open [ref=e7]", refs: { e7: { role: "button" } } },
				});
			writes.push([...argv]);
			return JSON.stringify({ success: true });
		},
	};
	const click = { call: "browser", arguments: { actions: ["click #1"] } };
	const { agent } = await createAgent({
		home,
		computer,
		faux: [
			{ call: "desktop", arguments: { actions: [] } },
			"done",
			{ call: "bash", arguments: { command: "echo should-never-run" } },
			"blocked",
			click,
			"checked",
			{ call: "codemode", arguments: { code: "return await tools.browser({actions:['click #2']})" } },
			"clicked",
		],
	});
	try {
		const state = await agent.conversation.agent(ctx);
		assert.deepEqual(state.tools.map((t) => t.name).sort(), ["bash", "browser", "codemode", "desktop"]);
		const turn = async () => {
			assert.equal((await (await agent.submit("Inspect", "followUp")).wait(ctx)).status, "done");
			return JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1));
		};
		assert.match(await turn(), /Open #1/);
		permitted = false;
		assert.match(await turn(), /Control held/);
		permitted = true;
		revision++;
		assert.match(await turn(), /Control changed.*Open #2/);
		assert.equal(writes.length, 0);
		assert.match(await turn(), /Open #3/);
		assert.equal(calls, 4);
		assert.deepEqual(writes, [["agent-browser", "--cdp", "9222", "--json", "click", "@e7"]]);
	} finally {
		await agent.close();
	}
	const reopened = await createAgent({ home, computer, faux: true });
	try {
		const state = await reopened.agent.conversation.agent(ctx);
		assert.deepEqual(state.tools.map((t) => t.name).sort(), ["bash", "browser", "codemode", "desktop"]);
	} finally {
		await reopened.agent.close();
	}
});

test("a control change during the focus check prevents dispatch and forces fresh observation", async () => {
	let epoch = 0;
	let reads = 0;
	const writes: string[][] = [];
	const session = createComputerSession({
		revision: () => epoch,
		async run(argv) {
			if (argv.includes("list-windows")) {
				if (++reads === 2) epoch++;
				return response([{ id: "dialog", is_focused: true, title: "Support", app_name: "gtk" }]);
			}
			if (argv.includes("snapshot")) return native;
			writes.push([...argv]);
			return response({});
		},
	});
	assert.match(await session.actions([]), /Invoice/);
	await session.actions(["click #1"]);
	assert.match(await session.actions(["click #1"]), /Control changed.*Invoice/s);
	assert.equal(writes.length, 0);
	await assert.rejects(createAgent({ computer: { cdp: 0, run: async () => "" } }), /CDP/);
});
