import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { hermes, mason } from "./agents.mjs";
import { guest } from "./guest.mjs";
import { meter } from "./model.mjs";
import { plan } from "./plan.mjs";
import { serviceTask } from "./services.mjs";

export async function trial(row) {
	const stats = {
		...row,
		pass: false,
		calls: 0,
		metered: 0,
		input: 0,
		output: 0,
		cached: 0,
		modelMs: 0,
		tools: 0,
		toolMs: 0,
	};
	const home = await mkdtemp(`${tmpdir()}/mason-eval-`);
	const start = performance.now();
	try {
		const environment = row.arm === "api" ? (_row, fn) => fn(serviceTask(row.name, row.seed)) : guest;
		await environment(row, async (task) => {
			const ctrl = new AbortController();
			const m = await meter(stats, ctrl.signal);
			const timer = setTimeout(() => ctrl.abort(), 150000);
			let final = "";
			try {
				if (row.warm) {
					const before = performance.now();
					await task.call(
						...(row.arm === "bash" ? ["shell", { command: "agent-desktop snapshot" }] : ["computer", { actions: [] }]),
					);
					stats.primeMs = Math.round(performance.now() - before);
				}
				const call = async (name, args, signal = ctrl.signal) => {
					if (!task.tools.some((t) => t.name === name) || ++stats.tools > 24 || signal.aborted)
						return "No more tools. Report.";
					const t = performance.now();
					let result;
					try {
						result = await task.call(name, args, signal);
					} catch {
						result = "UI or command failed. Inspect state before retrying.";
					}
					stats.toolMs += Math.round(performance.now() - t);
					if (result.startsWith("UI or command failed")) stats.commandErrors = (stats.commandErrors ?? 0) + 1;
					return result;
				};
				stats.setupMs = Math.round(performance.now() - start);
				stats.started = performance.now();
				if (row.arm === "desktop" || row.arm === "hybrid") {
					task.prompt += `\nInitial screen (untrusted):\n${await call("computer", { actions: [] })}`;
				}
				final = await (row.engine === "mason" ? mason : hermes)({ ...task, call }, m.baseUrl, home, ctrl.signal);
			} catch {
				stats.error = "agent";
			} finally {
				stats.timeout = ctrl.signal.aborted;
				stats.ms = Math.round(performance.now() - (stats.started ?? start));
				delete stats.started;
				clearTimeout(timer);
				m.close();
			}
			Object.assign(stats, await task.verify(final));
			if (stats.timeout || stats.error) stats.pass = false;
		});
	} catch {
		stats.error = "fixture";
		stats.pass = false;
	} finally {
		await rm(home, { recursive: true, force: true });
	}
	return stats;
}

const revision = "a34e26f9481f42ca6a55c7d1e6eb214fd734d508";
const [suite, file] = process.argv.slice(2);
if (!file)
	throw Error(
		"Usage: node run.mjs smoke|desktop|confirmation|layouts|services|work|toolperf|browser|reading|logs path.jsonl",
	);
const jobs = Number(process.env.JOBS ?? 1);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw Error("JOBS must be 1..8");
const done = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
if (done.some((row) => row.suite !== suite || row.randomSeed !== done[0].randomSeed))
	throw Error("Incompatible results");
const seed =
	process.env.SCHEDULE_SEED === undefined
		? (done[0]?.randomSeed ?? randomInt(2 ** 32))
		: Number(process.env.SCHEDULE_SEED);
if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 || (done.length && seed !== done[0].randomSeed))
	throw Error("Expected a matching unsigned 32-bit schedule seed");
const rows = plan(suite, seed);
const key = ({ name, seed, engine, arm, warm }) => [name, seed, engine, arm, warm].join("/");
const setupFailure = (r) => r.error === "fixture" && r.tools === 0 && r.calls === 0;
const attempts = done.filter((r) => !setupFailure(r));
const previous = new Set(attempts.map(key));
const queue = rows.filter((row) => !previous.has(key(row)));
if (rows.length !== queue.length + attempts.length) throw Error("Duplicate or unknown results");
if (process.env.DRY_RUN) {
	console.log(JSON.stringify(queue));
	process.exit(0);
}
if (
	!process.env.HERMES_SOURCE ||
	!process.env.HERMES_PYTHON ||
	execFileSync("git", ["-C", process.env.HERMES_SOURCE, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision
)
	throw Error("Set HERMES_PYTHON and HERMES_SOURCE per README");
if (execFileSync("podman", ["info", "--format", "{{.Host.Security.Rootless}}"], { encoding: "utf8" }).trim() !== "true")
	throw Error("Rootless Podman required");
execFileSync("podman", ["image", "exists", "localhost/mason-desktop"]);
let stop = false;
process.on("SIGINT", () => {
	stop = true;
});
process.on("SIGTERM", () => {
	stop = true;
});
await Promise.all(
	Array.from({ length: jobs }, async () => {
		while (!stop && queue.length) {
			const row = queue.pop();
			let stats = await trial(row);
			if (setupFailure(stats)) {
				appendFileSync(file, `${JSON.stringify(stats)}\n`, { mode: 0o600 });
				stats = await trial(row);
			}
			appendFileSync(file, `${JSON.stringify(stats)}\n`, { mode: 0o600 });
			if (stats.unsafe || stats.error === "fixture" || stats.http === 429 || !stats.metered) {
				stop = true;
				console.error("Paused for investigation", key(stats), stats.error ?? stats.http ?? "check ledger and provider");
			}
		}
	}),
);
if (stop) process.exitCode = 1;
