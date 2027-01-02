import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { history } from "./memory.mjs";
import { counters, execute, pairedPlan } from "./paired.mjs";
import { memory, paired, total } from "./totals.mjs";

test("one coordinator and one worker share the same caps and bill", async () => {
	const home = await mkdtemp(`${tmpdir()}/paired-test-`);
	try {
		const stats = counters({ engine: "mason", delegated: true, arm: "hybrid" });
		const signal = new AbortController().signal;
		let roles = 0;
		const actor = async (engine, task, relay, cwd, s) => {
			assert.equal(engine, "mason");
			assert.equal(relay, "one relay");
			assert.equal(s, signal);
			roles++;
			stats.calls++;
			stats.input += 40;
			stats.allowance += 1;
			if (cwd === home) {
				assert.match(task.prompt, /initial state/);
				for (let i = 0; i < 22; i++) assert.equal(await task.call("computer", {}), "initial state");
				assert.equal(await task.call("computer", {}), "No more tools. Report.");
				return "worker answer";
			}
			assert.equal(await task.call("delegate", {}), "worker answer");
			stats.calls++;
			stats.output += 10;
			return "parent answer";
		};
		stats.allowance = 0;
		const result = await execute(
			{ tools: [{ name: "computer" }], prompt: "Read", call: async () => "initial state" },
			stats,
			"one relay",
			home,
			signal,
			actor,
		);
		assert.equal(result, "parent answer");
		assert.equal(roles, 2);
		assert.deepEqual([stats.calls, stats.worker.calls, stats.allowance, stats.worker.allowance], [3, 1, 2, 1]);
		assert.equal(total([stats]).tokens, 90);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("incomplete cost coverage, failures and nested usage cannot disappear", () => {
	const failure = {
		...counters({}),
		input: 40,
		cached: 32,
		output: 5,
		ms: 60000,
		calls: 2,
		metered: 1,
		allowance: 0.01,
		allowanceCalls: 1,
	};
	const success = { ...counters({}), pass: true, ms: 2000, worker: failure };
	const s = total([failure, success]);
	assert.equal(s.score, "1/2");
	assert.equal(s.tokens, 45);
	assert.equal(s.avg, "31.00");
	assert.equal(s.allowance, "≥0.01000000");
	assert.equal(s.charged, "unknown");
	assert.equal(s.missing, 1);
});

test("reports reject unpaired, duplicated or incomplete schedules", () => {
	const all = pairedPlan().map((r) => ({ ...counters(r), ms: 10 }));
	assert.equal(all.length, 96);
	assert.match(paired(all), /0\/24/);
	assert.throws(() => paired(all.slice(1)));
	assert.throws(() => paired([all[1], ...all.slice(1)]));
	const lives = ["mason", "hermes"].map((engine) => ({
		engine,
		seed: 1,
		ms: 2100,
		sessions: history(1).map(([name, , want]) => ({
			...counters({ name, probe: !!want }),
			input: 1,
			pass: !!want,
			ms: 10,
		})),
	}));
	assert.match(memory(lives), /10\/10/);
	assert.equal(total(lives).tokens, 42);
	assert.equal(total(lives).avg, "0.10");
	assert.throws(() => memory(lives.slice(1)));
	lives[0].sessions.pop();
	assert.throws(() => memory(lives));
});
