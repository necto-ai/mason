import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { cases, desktopTask, fixture, string, tool } from "./desktop.mjs";
import { merchant } from "./merchant.mjs";
import { task } from "./work.mjs";

const exec = promisify(execFile);
const podman = async (...args) => (await exec("podman", args, { timeout: 15000, maxBuffer: 1024 * 1024 })).stdout;

export async function guest({ name, seed, arm, alternate }, use) {
	const id = `mason-${randomUUID()}`;
	let bridge;
	let run = (...argv) =>
		podman("exec", id, ...argv).catch((e) => {
			if (e.stdout?.startsWith("{")) return e.stdout;
			throw Error("Guest command failed");
		});
	const desktop = cases.includes(name);
	const spec = fixture(name, seed, alternate);
	const host = desktop ? await merchant(spec) : null;
	const flags = desktop
		? [
				"-v",
				`${host.dir}:/merchant:ro`,
				"-v",
				`${import.meta.dirname}/guest:/fixture:ro`,
				"-e",
				`FIXTURE=${JSON.stringify(spec)}`,
			]
		: [];
	try {
		await podman(
			"run",
			"--detach",
			"--name",
			id,
			"--network",
			"none",
			"--pids-limit",
			"320",
			"--memory",
			"1400m",
			"--log-driver",
			"none",
			...flags,
			"localhost/mason-desktop",
			...(desktop ? ["bash", "/fixture/start"] : ["sleep", "300"]),
		);
		if (desktop) {
			if (arm !== "bash") {
				bridge = spawn("podman", ["exec", "-i", id, "python3", "/fixture/bridge.py"], {
					stdio: ["pipe", "pipe", "ignore"],
				});
				bridge.stdin.on("error", () => {});
				const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
				run = async (...argv) => {
					bridge.stdin.write(`${JSON.stringify(argv)}\n`);
					const result = JSON.parse((await lines.next()).value);
					if (result === null) throw Error("Guest command failed");
					return result;
				};
			}
			const state = await host.start(run);
			for (let i = 0; i < 160; i++) {
				if (await run("xdotool", "search", "--name", "^Merchant$").catch(() => "")) {
					const windows = JSON.parse(await run("agent-desktop", "list-windows").catch(() => "{}"));
					if (windows.data?.some((w) => w.is_focused && w.title === "Merchant"))
						return await use(await desktopTask(spec, arm, run, state), run, id);
				}
				await delay(100);
			}
			throw Error("Desktop did not become ready");
		}
		const t = task(name, seed);
		const populate = (files) =>
			run(
				"python3",
				"-c",
				"import sys,json,pathlib; files=json.loads(sys.argv[1])\nfor path,text in files.items():\n p=pathlib.Path(path);p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)",
				JSON.stringify(files),
			);
		await populate(t.files);
		return await use(
			{
				prompt: `${t.prompt}\nAvailable workspace files: ${Object.keys(t.files).sort().join(", ")}`,
				instructions:
					"Use the shell in /work. Batch independent reads together. Compute, write and validate results in one command when practical. Use executable assertions to check constraints. Report the requested facts concisely.",
				tools: [
					tool(
						"shell",
						"Run a Bash command in /work on Debian with Python 3. Files persist. Output capped at 8000 characters.",
						{ command: string },
					),
				],
				// biome-ignore lint/suspicious/noTemplateCurlyInString: PIPESTATUS is expanded by Bash.
				call: async (_, args) =>
					run(
						"bash",
						"-c",
						'timeout 12 bash -c "$1" 2>&1 | head -c 8000; echo; echo exit=${PIPESTATUS[0]}',
						"_",
						args.command,
					),
				async verify(final) {
					const read = (path) => run("cat", "--", path).catch(() => "");
					let pass = await t.verify(final, read);
					if (pass && name === "bugfix-python") {
						const hidden = task(name, (seed % 5) + 1);
						const { "billing.py": _, ...inputs } = hidden.files;
						await populate(inputs);
						await run("rm", "-f", "results.json");
						await run("timeout", "5", "python3", "billing.py").catch(() => {});
						const fresh = JSON.parse((await read("results.json")) || "null");
						pass =
							Array.isArray(fresh) &&
							fresh.length === hidden.expected.length &&
							hidden.expected.every((want, i) => Object.entries(want).every(([k, v]) => fresh[i]?.[k] === v));
					}
					return { category: "work", pass };
				},
			},
			run,
		);
	} finally {
		bridge?.stdin.end();
		await host?.close();
		await podman("rm", "-t", "0", "-f", id);
	}
}
