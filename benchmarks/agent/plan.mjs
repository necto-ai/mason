import { cases } from "./desktop.mjs";
import { services } from "./services.mjs";
import { toolperf } from "./toolperf.mjs";
import { cases as work } from "./work.mjs";

const engines = ["mason", "hermes"];
const seeds = [1, 2, 3, 4, 5];
export function plan(suite, randomSeed = 312) {
	let state = randomSeed;
	function random(n) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((n * state) / 4294967296);
	}
	function shuffle(rows) {
		for (let i = rows.length - 1; i > 0; i--) {
			const j = random(i + 1);
			[rows[i], rows[j]] = [rows[j], rows[i]];
		}
		return rows;
	}
	const upstream = suite === "toolperf";
	const api = suite === "services";
	const full = suite === "desktop" || suite === "confirmation",
		alternate = suite === "layouts",
		shell = upstream || suite === "work";
	if (!(full || alternate || api || shell || suite === "smoke"))
		throw Error("Choose smoke, desktop, confirmation, layouts, services, work or toolperf");
	const rows = [];
	for (const name of api
		? services
		: upstream
			? toolperf
			: shell
				? work
				: full || alternate
					? cases
					: ["lost", "picker"]) {
		const warmSeeds = shuffle([...seeds]).slice(0, 2);
		for (const seed of upstream ? [1, 2, 3] : api || shell || full ? seeds : [2]) {
			for (const warm of alternate ? [false, true] : [full && warmSeeds.includes(seed)]) {
				for (const engine of engines) {
					// The three-way ablation is on Mason. Compare the same hybrid tool directly against Hermes.
					const arms = api
						? ["api"]
						: shell
							? ["shell"]
							: engine === "mason" && (suite === "desktop" || alternate)
								? ["bash", "desktop", "hybrid"]
								: ["hybrid"];
					for (const arm of arms) rows.push({ suite, randomSeed, name, seed, engine, arm, warm, alternate });
				}
			}
		}
	}
	return shuffle(rows);
}
