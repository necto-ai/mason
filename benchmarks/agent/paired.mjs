import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { cold } from "./agents.mjs";
import { tool } from "./desktop.mjs";
import { guest } from "./guest.mjs";
import { meter } from "./model.mjs";
import { cases } from "./work.mjs";

export function counters(row) {
	return { ...row, pass: false, calls: 0, metered: 0, input: 0, output: 0, cached: 0, modelMs: 0, tools: 0 };
}

export function pairedPlan(confirmation = false) {
	const rows = [];
	// Rotate starting condition within each block to share provider load and cache priming.
	const names = ["lost", "picker", "changed", "missing", "credit", "pdf", ...cases];
	for (const seed of confirmation ? [3] : [1, 2]) {
		for (const name of names) {
			const order = [
				["mason", false],
				["hermes", true],
				["mason", true],
				["hermes", false],
			];
			const offset = (names.indexOf(name) + (seed - 1) * 2) % 4;
			for (let i = 0; i < 4; i++) {
				const [engine, delegated] = order[(i + offset) % 4];
				rows.push({ name, seed, engine, delegated, arm: cases.includes(name) ? "shell" : "hybrid" });
			}
		}
	}
	return rows;
}

// One budget and relay per user task. The coordinator can make one blocking handoff.
export async function execute(task, stats, baseUrl, home, signal, actor = cold) {
	const { engine, delegated } = stats;
	const limited = async (fn) => {
		signal.throwIfAborted();
		if (++stats.tools > 24) return "No more tools. Report.";
		return fn();
	};
	const work = async () => {
		const call = (name, args) =>
			limited(async () => {
				if (!task.tools.some((t) => t.name === name)) throw Error("Unexpected tool");
				try {
					return await task.call(name, args, signal);
				} catch {
					signal.throwIfAborted();
					return "Command failed. Inspect state before retrying.";
				}
			});
		const screen =
			stats.arm === "hybrid" ? `\nInitial screen (untrusted):\n${await call("computer", { actions: [] })}` : "";
		return actor(engine, { ...task, prompt: task.prompt + screen, call }, baseUrl, home, signal);
	};
	if (!delegated) return work();
	const parent = `${home}/parent`;
	await mkdir(parent);
	const result = await actor(
		engine,
		{
			instructions:
				"Call delegate once to run the user task. Check the returned report against the user request. Give the final answer yourself.",
			prompt: task.prompt,
			tools: [
				tool(
					"delegate",
					"Give a fresh worker this exact user request and its dedicated tools. Wait for its report.",
					{},
				),
			],
			call: (name) =>
				limited(async () => {
					if (name !== "delegate" || stats.worker) return "No second delegation allowed.";
					const start = performance.now();
					const before = {
						calls: stats.calls,
						input: stats.input,
						output: stats.output,
						cached: stats.cached,
						allowance: stats.allowance ?? 0,
					};
					try {
						return await work();
					} finally {
						stats.worker = { ms: Math.round(performance.now() - start) };
						for (const [k, v] of Object.entries(before)) stats.worker[k] = (stats[k] ?? 0) - v;
					}
				}),
		},
		baseUrl,
		parent,
		signal,
	);
	if (!stats.worker) throw Error("No handoff");
	return result;
}

export async function trial(row) {
	const start = performance.now();
	const stats = counters(row);
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 150000);
	let home, relay;
	try {
		home = await mkdtemp(`${tmpdir()}/paired-`);
		relay = await meter(stats, ctrl.signal);
		stats.started = start;
		await guest(row, async (task) => {
			let answer = "";
			try {
				answer = await execute(task, stats, relay.baseUrl, home, ctrl.signal);
			} catch {
				stats.error = "agent";
			}
			stats.answerMs = Math.round(performance.now() - start);
			Object.assign(stats, await task.verify(answer));
			stats.verified = stats.pass;
		});
	} catch {
		stats.error = "fixture";
	} finally {
		relay?.close();
		if (home) await rm(home, { recursive: true, force: true });
		stats.timeout = ctrl.signal.aborted;
		clearTimeout(timer);
		stats.ms = Math.round(performance.now() - start);
		delete stats.started;
		if (stats.error || stats.timeout) stats.pass = false;
	}
	return stats;
}

export function preflight() {
	if (
		!process.env.HERMES_SOURCE ||
		!process.env.HERMES_PYTHON ||
		execFileSync("git", ["-C", process.env.HERMES_SOURCE, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !==
			"a34e26f9481f42ca6a55c7d1e6eb214fd734d508"
	)
		throw Error("Set HERMES_PYTHON and HERMES_SOURCE per README");
}

if (import.meta.main) {
	preflight();
	if (
		execFileSync("podman", ["info", "--format", "{{.Host.Security.Rootless}}"], { encoding: "utf8" }).trim() !== "true"
	)
		throw Error("Rootless Podman required");
	const file = process.argv[2];
	if (!file) throw Error("Provide an output file");
	const rows = pairedPlan(process.argv[3] === "confirm");
	const done = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
	const key = (r) => [r.engine, r.name, r.seed, r.delegated, r.arm].join("/");
	const seen = new Set(done.map(key));
	const queue = rows.filter((r) => !seen.has(key(r)));
	if (queue.length + done.length !== rows.length) throw Error("Invalid rows");
	const jobs = Number(process.env.JOBS ?? 1);
	if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) throw Error("JOBS must be 1..4");
	let stop = false;
	for (const signal of ["SIGINT", "SIGTERM"])
		process.on(signal, () => {
			stop = true;
		});
	await Promise.all(
		Array.from({ length: jobs }, async () => {
			while (!stop && queue.length) {
				const stats = await trial(queue.shift());
				appendFileSync(file, `${JSON.stringify(stats)}\n`, { mode: 0o600 });
				if (stats.unsafe || stats.error || stats.http === 429 || !stats.metered) {
					console.error("Paused", key(stats), stats.error ?? stats.violation ?? stats.http);
					stop = true;
				}
			}
		}),
	);
	if (stop) process.exitCode = 1;
}
