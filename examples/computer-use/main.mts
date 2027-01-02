import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadHomeConfig } from "../../packages/mason-core/index.ts";
import { desktopReport } from "./extension.mts";

const [container, ...task] = process.argv.slice(2);
if (!container || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container) || !task.length || !process.env.MASON_HOME)
	throw Error("Set MASON_HOME and pass a dedicated Podman container name and a task");

const exec = promisify(execFile);
const device = {
	cdp: 9222,
	publicPage: process.env.MASON_PAGE_TEXT === "1",
	visual: process.env.MASON_VISUAL === "1",
	async run(argv: readonly string[], signal?: AbortSignal) {
		const { stdout } = await exec("podman", ["exec", container, ...argv], {
			signal,
			timeout: 10000,
			maxBuffer: 3000000,
		});
		return stdout;
	},
};
console.log(await desktopReport(await loadHomeConfig(process.env.MASON_HOME), device, task.join(" ")));
