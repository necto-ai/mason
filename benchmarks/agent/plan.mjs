import { browsing } from "./browser.mjs";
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
	const api = suite === "services";
	const full = suite === "desktop" || suite === "confirmation";
	const alternate = suite === "layouts";
	const shell = ["work", "toolperf", "logs"].includes(suite);
	const names = new Map([
		["smoke", ["lost", "picker"]],
		["desktop", cases],
		["confirmation", cases],
		["layouts", cases],
		["services", services],
		["work", work],
		["toolperf", toolperf],
		["browser", browsing],
		["reading", browsing],
		["logs", ["err_big_file_read"]],
	]).get(suite);
	if (!names) throw Error("Unknown benchmark suite");
	const repeats = ["toolperf", "browser", "reading"].includes(suite) ? [1, 2, 3] : api || shell || full ? seeds : [2];
	const rows = [];
	for (const name of names) {
		const warmSeeds = shuffle([...seeds]).slice(0, 2);
		for (const seed of repeats) {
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
