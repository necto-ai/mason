import { cases } from "./desktop.mjs";
import { services } from "./services.mjs";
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
	const matrix = suite === "desktop",
		alternate = suite === "layouts",
		shell = suite === "work";
	if (!(matrix || alternate || api || shell || suite === "smoke"))
		throw Error("Choose smoke, desktop, layouts, services or work");
	const rows = [];
	for (const name of api ? services : shell ? work : matrix || alternate ? cases : ["lost", "picker"]) {
		const warmSeeds = shuffle([...seeds]).slice(0, 2);
		for (const seed of api || shell || matrix ? seeds : [2]) {
			for (const warm of alternate ? [false, true] : [matrix && warmSeeds.includes(seed)]) {
				for (const engine of engines) {
					// The three-way ablation is on Mason. Compare the same hybrid tool directly against Hermes.
					const arms = api
						? ["api"]
						: shell
							? ["shell"]
							: engine === "mason" && (matrix || alternate)
								? ["bash", "desktop", "hybrid"]
								: ["hybrid"];
					for (const arm of arms) rows.push({ suite, randomSeed, name, seed, engine, arm, warm, alternate });
				}
			}
		}
	}
	return shuffle(rows);
}
