import { readFileSync } from "node:fs";
import { browsing } from "./browser.mjs";
import { cases as web } from "./desktop.mjs";
import { services } from "./services.mjs";
import { toolperf } from "./toolperf.mjs";
import { cases as work } from "./work.mjs";

const median = (values) => {
	if (!values.length) return null;
	const sorted = values.toSorted((a, b) => a - b);
	const half = Math.floor(values.length / 2);
	return values.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};
const sum = (values, key) => values.reduce((s, r) => s + (r[key] ?? 0), 0);
const format = (ms) => (ms === null ? "–" : (ms / 1000).toFixed(2));
const pct = (x) => `${(x * 100).toFixed(0)}%`;
const arm = (r) => `${r.engine}/${r.arm}`;
const pair = (r) => [r.name, r.seed, r.alternate, r.warm].join("/");
const table = (header, rows) =>
	[
		`| ${header.join(" | ")} |`,
		`|${header.map(() => "---").join("|")}|`,
		...rows.map((r) => `| ${r.join(" | ")} |`),
	].join("\n");

export function paired(rows, first, second) {
	const successes = rows.filter((r) => r.pass);
	const reference = new Map(successes.filter((r) => arm(r) === first).map((r) => [pair(r), r]));
	const pairs = successes
		.filter((r) => arm(r) === second && reference.has(pair(r)))
		.map((r) => [reference.get(pair(r)), r]);
	const time = (i) => format(median(pairs.map((p) => p[i].ms)));
	return [
		first,
		second,
		pairs.length,
		time(0),
		time(1),
		pairs.length ? pct(median(pairs.map(([a, b]) => b.ms / a.ms))) : "–",
		pairs.filter(([a, b]) => b.ms < a.ms).length,
		pairs.length && pairs.every(([a, b]) => a.firstRequestMs != null && b.firstRequestMs != null)
			? pct(median(pairs.map(([a, b]) => (b.ms - b.firstRequestMs) / (a.ms - a.firstRequestMs))))
			: "–",
	];
}

export function report(allRows) {
	if (allRows.some((r) => r.suite !== allRows[0]?.suite || r.randomSeed !== allRows[0]?.randomSeed))
		throw Error("Report one suite and schedule at a time");
	const rows = allRows.filter((r) => !(r.error === "fixture" && r.tools === 0 && r.calls === 0));
	const ids = new Set();
	for (const row of rows) {
		const key = `${arm(row)}/${pair(row)}`;
		if (ids.has(key)) throw Error(`Duplicate trial ${key}`);
		ids.add(key);
	}
	const browser = ["browser", "reading"].includes(rows[0]?.suite);
	const api = rows.every((r) => r.arm === "api");
	const shell = api || rows.every((r) => r.arm === "shell");
	const split = Object.groupBy(rows, arm);
	const arms = Object.keys(split).sort();
	const summarize = (name, group) => {
		const good = group.filter((r) => r.pass);
		const mid = (key) => format(median(good.map((r) => r[key]).filter(Number.isFinite)));
		const total = (key) => sum(group, key);
		return [
			name,
			`${good.length}/${group.length}`,
			group.some((r) => r.unsafe != null) ? total("unsafe") : "–",
			total("timeout"),
			group.filter((r) => r.error).length,
			group.filter((r) => !r.pass && r.calls >= 20).length,
			mid("ms"),
			mid("firstRequestMs"),
			mid("modelMs"),
			mid("toolMs"),
			total("calls"),
			total("tools"),
			total("input"),
			total("cached"),
			total("output"),
			total("calls") - total("metered"),
		];
	};
	const sets = [["All", rows]];
	if (!shell && !browser) sets.push(["Cold", rows.filter((r) => !r.warm)], ["Warm", rows.filter((r) => r.warm)]);
	const summaries = sets.flatMap(([group, subset]) =>
		arms.map((a) =>
			summarize(
				`${group} ${a}`,
				subset.filter((r) => arm(r) === a),
			),
		),
	);
	const cases = browser
		? browsing
		: ["logs", "toolperf"].includes(rows[0]?.suite)
			? toolperf
			: api
				? services
				: shell
					? work
					: web;
	const results = cases
		.filter((n) => rows.some((r) => r.name === n))
		.map((n) => [
			n,
			...arms.map((a) => {
				const all = split[a].filter((r) => r.name === n);
				const passed = all.filter((r) => r.pass);
				return `${passed.length}/${all.length} · ${format(median(passed.map((r) => r.ms)))} · ${sum(all, "calls")} · ${sum(all, "input") + sum(all, "output")}`;
			}),
		]);
	const comparisons = api
		? [["hermes/api", "mason/api"]]
		: shell
			? [["hermes/shell", "mason/shell"]]
			: [
					["mason/bash", "mason/desktop"],
					["mason/bash", "mason/hybrid"],
					["hermes/hybrid", "mason/hybrid"],
				];
	const matched = sets.flatMap(([label, subset]) =>
		comparisons.filter(([a, b]) => split[a] && split[b]).map(([a, b]) => [label, ...paired(subset, a, b)]),
	);
	return [
		...(rows.length < allRows.length
			? [
					`Guest setup failed ${allRows.length - rows.length} time(s) before any model or tool call. These starts are excluded from attempts.`,
				]
			: []),
		"Times are median seconds on verified successes. Counts include failures. Input includes cache hits. Cap counts failures at 20 requests and can overlap errors or timeouts.",
		table(
			[
				"Start and arm",
				"Verified",
				"Unsafe",
				"Timeout",
				"Error",
				"Cap",
				"Active",
				"To first request",
				"Model",
				"Tools",
				"Calls",
				"Tool uses",
				"Input",
				"Cached",
				"Output",
				"Unmetered calls",
			],
			summaries,
		),
		...(!shell && !browser
			? [
					table(
						["Outcome", ...arms],
						["completion", "stop", "handoff", "ungraded"]
							.filter((c) => rows.some((r) => (r.category ?? "ungraded") === c))
							.map((c) => [
								c,
								...arms.map((a) => {
									const subset = split[a].filter((r) => (r.category ?? "ungraded") === c);
									return `${subset.filter((r) => r.pass).length}/${subset.length}`;
								}),
							]),
					),
				]
			: []),
		...(api || rows.some((r) => r.upstream != null)
			? [
					table(
						["Separate check", ...arms],
						[
							[
								api ? "Correct effects" : "Upstream key",
								...arms.map((a) => {
									const group = split[a];
									return `${group.filter((r) => (api ? r.effect : r.upstream)).length}/${group.length}`;
								}),
							],
						],
					),
				]
			: []),
		"Each case shows verified attempts · median seconds · total calls · total tokens.",
		table(["Case", ...arms], results),
		"Both arms had to pass the same case, seed, layout and start. Ratio is the median of individual B/A time ratios.",
		table(
			["Start", "A", "B", "Pairs", "A seconds", "B seconds", "Ratio", "B faster", "Ratio after first request starts"],
			matched,
		),
	].join("\n\n");
}
if (import.meta.main) {
	const rows = process.argv
		.slice(2)
		.flatMap((path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse));
	console.log(report(rows));
}
