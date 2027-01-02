import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { fixture } from "./desktop.mjs";
import { guest } from "./guest.mjs";
import { model } from "./model.mjs";

// A real public SDK turn, without either evaluation adapter or the metering proxy.
const home = await mkdtemp(`${tmpdir()}/mason-demo-`);
try {
	await mkdir(`${home}/service`);
	await writeFile(`${home}/service/settings.json`, JSON.stringify({ provider: "opencode-go", model, thinking: "low" }));
	const key = JSON.parse(await readFile(`${homedir()}/.pi/agent/auth.json`))["opencode-go"].key;
	const spec = fixture("pdf", 3, false);
	await guest({ ...spec, seed: 3, arm: "hybrid" }, async (_task, _run, id) => {
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				`${import.meta.dirname}/../../examples/computer-use/main.mts`,
				id,
				`Read the code in the PDF receipt for order ${spec.order}. Reply with just the code.`,
			],
			{ env: { PATH: process.env.PATH, HOME: homedir(), OPENCODE_API_KEY: key, MASON_HOME: home }, timeout: 120000 },
		);
		if (!stdout.includes(spec.code)) throw Error("Receipt code missing from report");
		console.log(`PDF receipt verified: ${spec.code}`);
	});
} finally {
	await rm(home, { recursive: true, force: true });
}
