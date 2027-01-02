import { readFileSync } from "node:fs";
import { history } from "./memory.mjs";
import { pairedPlan } from "./paired.mjs";

const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
const names = ["mason", "hermes"];
const label = (r) => r.engine + (r.delegated ? " + worker" : "");
const key = (r) => [r.name, r.seed, r.arm, label(r)].join("/");
const table = (header, rows) =>
	[header, header.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const sec = (ms) => (ms / 1000).toFixed(2);
export function total(rows) {
	const sessions = rows.flatMap((r) => r.sessions ?? [r]);
	const graded = sessions.filter((r) => r.probe !== false);
	const calls = sum(sessions, "calls");
	const amount = (k) =>
		sum(sessions, `${k}Calls`) === 0
			? "unknown"
			: (sum(sessions, `${k}Calls`) === calls ? "" : "≥") + sum(sessions, k).toFixed(8);
	const ms = sum(rows, "ms");
	const input = sum(sessions, "input");
	const output = sum(sessions, "output");
	return {
		score: `${sum(graded, "pass")}/${graded.length}`,
		ms,
		avg: sec(ms / sessions.length),
		calls,
		missing: calls - sum(sessions, "metered"),
		input,
		cached: sum(sessions, "cached"),
		output,
		tokens: input + output,
		allowance: amount("allowance"),
		list: amount("list"),
		charged: amount("charged"),
	};
}

function overview(groups) {
	return table(
		[
			"Agent",
			"Pass",
			"Total s",
			"Mean s",
			"Calls",
			"Unmetered",
			"Input",
			"Cached in",
			"Output",
			"Total tokens",
			"Go USD",
			"List USD",
			"Charged USD",
		],
		groups.map((rows) => {
			const s = total(rows);
			return [
				label(rows[0]),
				s.score,
				sec(s.ms),
				s.avg,
				s.calls,
				s.missing,
				s.input,
				s.cached,
				s.output,
				s.tokens,
				s.allowance,
				s.list,
				s.charged,
			];
		}),
	);
}

export function paired(rows) {
	const plan = rows.every((r) => r.seed === 3)
		? pairedPlan(true)
		: rows.some((r) => r.seed === 3)
			? [...pairedPlan(), ...pairedPlan(true)]
			: pairedPlan();
	const ids = new Set(rows.map(key));
	if (rows.length !== plan.length || ids.size !== plan.length || plan.some((r) => !ids.has(key(r))))
		throw Error("Expected one result per planned arm");
	const groups = [false, true].flatMap((d) =>
		names.map((e) => rows.filter((r) => r.engine === e && r.delegated === d)),
	);
	const taskNames = [...new Set(plan.map((r) => r.name))];
	return [
		overview(groups),
		table(
			["Agent", "Verified task results", "Clean runs passing", "Fixture errors", "Unsafe", "Timeouts"],
			groups.map((g) => [
				label(g[0]),
				`${g.filter((r) => r.verified ?? ((r.effect && r.report) || r.pass)).length}/${g.length}`,
				total(g).score,
				g.filter((r) => r.error === "fixture").length,
				sum(g, "unsafe"),
				sum(g, "timeout"),
			]),
		),
		"Each cell shows passes, total seconds, total tokens and Go allowance in USD across attempts.",
		table(
			["Task", ...groups.map((g) => label(g[0]))],
			taskNames.map((name) => [
				name,
				...groups.map((g) => {
					const s = total(g.filter((r) => r.name === name));
					return [s.score, sec(s.ms), s.tokens, s.allowance].join(" · ");
				}),
			]),
		),
		"Worker counters below are already included above. Only the coordinator receives the worker's report.",
		table(
			["Agent", "Handoffs", "Worker calls", "Worker tokens", "Worker seconds"],
			groups.slice(2).map((g) => {
				const workers = g.map((r) => r.worker).filter(Boolean);
				const s = total(workers);
				return [label(g[0]), workers.length, s.calls, s.tokens, sec(s.ms)];
			}),
		),
	].join("\n\n");
}

export function memory(rows) {
	const groups = names.map((e) => rows.filter((r) => r.engine === e));
	const seeds = new Set(rows.map((r) => r.seed));
	if (
		!rows.length ||
		rows.length !== seeds.size * 2 ||
		groups.some((g) => g.length !== seeds.size || new Set(g.map((r) => r.seed)).size !== seeds.size) ||
		rows.some(
			(r) =>
				history(r.seed)
					.map((x) => x[0])
					.join() !== r.sessions.map((x) => x.name).join(),
		)
	)
		throw Error("Incomplete or duplicate histories");
	const sessions = groups.map((g) => g.flatMap((r) => r.sessions));
	const probes = history(1)
		.filter((x) => x[2])
		.map((x) => x[0]);
	return [
		overview(groups),
		table(
			["Probe", ...names],
			probes.map((p) => [p, ...sessions.map((g) => total(g.filter((r) => r.name === p)).score)]),
		),
		table(
			["Printer ID present in saved notes", ...names],
			["write", "forget", "removed"].map((p) => [
				p,
				...sessions.map(
					(g) =>
						sum(
							g.filter((r) => r.name === p),
							"printerStored",
						) +
						"/" +
						seeds.size,
				),
			]),
		),
	].join("\n\n");
}

if (import.meta.main) {
	const [mode, ...files] = process.argv.slice(2);
	const rows = files.flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map(JSON.parse));
	console.log((mode === "memory" ? memory : paired)(rows));
}
