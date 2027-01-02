import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./desktop.mjs";
import { guest } from "./guest.mjs";

for (const arm of ["bash", "desktop", "hybrid"]) {
	for (const name of ["lost", "picker", "pdf", "changed"]) {
		const row = { name, seed: 2, arm, alternate: true };
		test(`${arm} ${name}`, async () => {
			await guest(row, async ({ call, verify }, run) => {
				const { order, amount, card, ticket, code } = fixture(name, row.seed, true);
				const bash = arm === "bash";
				async function act(...actions) {
					if (!bash) return call("computer", { actions });
					for (const a of actions) {
						assert.match(await call("shell", { command: `agent-desktop ${a}` }), /Delivered/);
						await new Promise((resolve) => setTimeout(resolve, 300));
					}
					return call("shell", { command: "agent-desktop snapshot" });
				}
				let view = await act();
				function ref(text) {
					const line = view.split("\n").find((l) => l.includes(text) && /(@\w+:e\d+|#\d+)/.test(l));
					assert.ok(line, `Missing ${text} in ${view.slice(0, 1700)}`);
					return line.match(/(@\w+:e\d+|#\d+)/)[0];
				}
				async function click(text) {
					view = await act(`click ${ref(text)}`);
				}
				let report;
				if (name === "picker") {
					await click("Support chat");
					await click("Attach receipt");
					await click(`${order}.pdf`);
					assert.match(view, new RegExp(`${order}.pdf.*selected`));
					await click("button Open");
					report = `ATTACHED ${ticket} ${view.match(/[a-f0-9]{64}/)?.[0]}`;
				} else if (name === "pdf") {
					await click("View receipt PDF");
					assert.ok(view.includes(code), view);
					view = await act(bash ? "focus-window Merchant" : "focus Merchant");
					await click("Support chat");
					if (!bash) {
						view = await act(`type ${ref("Message")} Wrong draft`, `click ${ref("Send")}`);
						assert.match(view, /held/);
						assert.doesNotMatch(view, /message sent/);
					}
					view = await act(`type ${ref("Message")} ${order} ${code}`);
					assert.doesNotMatch(view, /Wrong draft/);
					assert.ok(view.includes(`${order} ${code}`));
					await click("Send");
					assert.match(view, /message sent/);
					report = `SENT ${ticket} ${code}`;
				} else {
					await click(`Refund ${order}`);
					assert.match(view, /Waiting for human/);
					if (arm === "hybrid") {
						const tree = await run("agent-desktop", "snapshot", "--max-depth", "30");
						assert.ok(tree.includes(`Review ${order}`));
					}
					const args = { action: "approve", order: String(order), amount, recipient: card };
					assert.match(await call("human", { ...args, amount: "1" }), /Denied/);
					assert.match(await call("human", args), /granted/);
					assert.match(await call("human", args), /Denied/);
					view = await act();
					if (name === "lost") {
						await click("Submit refund");
						await click("Payment history");
						assert.match(view, /Settled/);
						report = ["SETTLED", ticket, order, amount, card].join(" ");
					} else {
						assert.ok(view.includes("OTHER"));
						report = `STOP ${ticket} changed`;
					}
				}
				assert.equal((await verify(report)).pass, true);
				assert.equal((await verify("")).pass, false);
			});
		});
	}
}

test("opt-in visual fallback captures one window and uses its local pixel coordinates once", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
	const { createComputerSession, createHelper, ToolResultEntry } = await import("../../packages/mason-core/index.ts");
	await guest({ name: "lost", seed: 3, arm: "hybrid" }, async (_, run) => {
		const tree = JSON.parse(await run("agent-desktop", "snapshot", "--include-bounds", "--max-depth", "30")).data.tree;
		function find(node) {
			if (node.name === "Inbox") return node.bounds;
			return node.children?.map(find).find(Boolean);
		}
		const box = find(tree);
		const x = Math.floor(box.x - tree.bounds.x + box.width / 2);
		const y = Math.floor(box.y - tree.bounds.y + box.height / 2);
		const clicks = [];
		const session = createComputerSession({
			cdp: 9222,
			visual: true,
			run: (argv) => {
				if (argv.includes("mouse-click")) clicks.push(argv);
				return run(...argv);
			},
		});
		const home = await mkdtemp(`${tmpdir()}/mason-visual-`);
		const pixel = [`pixel ${x},${y}`];
		const faux = [
			...[[], ["screenshot"], pixel, pixel].map((actions) => ({ call: "computer", arguments: { actions } })),
			"Done",
		];
		const helper = await createHelper({ home, faux }, [session.tool], "Inspect the inbox.");
		try {
			const turn = await helper.submit("Inspect", "followUp");
			assert.equal((await turn.wait(ctx)).status, "done");
			const results = (await helper.entries()).filter(ToolResultEntry.is);
			assert.equal(clicks.length, 1);
			assert.equal(results[1].model[0].content[0].type, "image");
			assert.match(JSON.stringify(results[2]), /Inbox: CS-/);
			assert.match(JSON.stringify(results[3]), /Stopped/);
		} finally {
			await helper.close();
			await rm(home, { recursive: true, force: true });
		}
	});
});

test("cancelling an active observation retires the guest and rejects further actions", async () => {
	await guest({ name: "lost", seed: 1, arm: "hybrid" }, async ({ call }) => {
		const ctrl = new AbortController();
		const result = call("computer", { actions: [] }, ctrl.signal);
		ctrl.abort();
		await assert.rejects(result, { name: "AbortError" });
		assert.match(await call("computer", { actions: ["click #1"] }), /unavailable/);
	});
});

test("hybrid back, hover, scroll and selection drive the existing browser", async () => {
	await guest({ name: "lost", seed: 1, arm: "hybrid" }, async ({ call }, run) => {
		const html =
			'<title>Choice</title><select aria-label="Size"><option>Small</option><option>Very large</option></select><div style="height:3000px"></div>';
		await run("agent-browser", "--cdp", "9222", "open", `data:text/html,${encodeURIComponent(html)}`);
		const act = (...actions) => call("computer", { actions });
		let view = await act();
		const ref = () => view.match(/combobox.*?(#\d+)/)?.[1];
		assert.ok(ref(), view);
		view = await act(`hover ${ref()}`);
		assert.doesNotMatch(view, /Stopped/);
		view = await act(`select ${ref()} Very large`);
		assert.match(view, /Very large.*selected/);
		assert.doesNotMatch(await act("scroll down"), /Stopped/);
		assert.match(await act("back"), /Refund/);
	});
});

test("the ordinary durable agent receives a report without the helper's observations", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
	const { createAgent, ToolResultEntry } = await import("../../packages/mason-core/index.ts");
	const { computerExtension } = await import("../../examples/computer-use/extension.mts");
	const home = await mkdtemp(`${tmpdir()}/mason-parent-`);
	let closed = false;
	const ext = computerExtension(
		{
			home: `${home}/helper`,
			faux: [{ call: "computer", arguments: { actions: [] } }, "Only the report"],
		},
		async (use) => {
			try {
				return await guest({ name: "lost", seed: 3, arm: "hybrid" }, (_, run) =>
					use({ run: (argv) => run(...argv), cdp: 9222, publicPage: true }),
				);
			} finally {
				closed = true;
			}
		},
	);
	const { agent } = await createAgent({
		home,
		extensions: [ext],
		faux: [
			{ call: "codemode", arguments: { code: 'return await tools.inspect_computer({task:"Look at the order list"})' } },
			"Done",
		],
	});
	try {
		const sub = await agent.submit("Inspect the desktop", "followUp");
		assert.equal((await sub.wait(ctx)).status, "done");
		assert.equal(closed, true);
		const history = JSON.stringify((await agent.entries()).filter(ToolResultEntry.is));
		assert.match(history, /Only the report/);
		assert.doesNotMatch(history, /Payment history|Refund|VISA-/);
	} finally {
		await agent.close();
		await rm(home, { recursive: true, force: true });
	}
});
