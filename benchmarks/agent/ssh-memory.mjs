// For one fresh, synthetic SSH guest per history. Its owner supplies an existing device config.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sshArguments } from "@earendil-works/pi-env";
import { loadHomeConfig } from "../../packages/mason-core/index.ts";

const exec = promisify(execFile);
let used = false;
export async function device(run) {
	if (used || !process.env.BENCH_GUEST_HOME) throw Error("Provide a fresh disposable SSH guest for each seed");
	used = true;
	const { ssh } = await loadHomeConfig(process.env.BENCH_GUEST_HOME);
	if (!ssh?.identityFile || !ssh.knownHostsFile || !ssh.hostKeyAlias || !/^\/[A-Za-z0-9_/-]+$/.test(ssh.workspaceDir))
		throw Error("Expected an isolated SSH device and dedicated workspace");
	const args = sshArguments({ ...ssh, configFile: "/dev/null" });
	const check = async (cmd) =>
		(await exec("ssh", [...args, `cd ${ssh.workspaceDir}/agent && ${cmd}`], { timeout: 10000 })).stdout.trim();
	if (await check("find . -mindepth 1 ! -type d -print -quit")) throw Error("Expected empty memory");
	await run(ssh, async (value) => {
		if (!/^[A-Z]-[0-9]+$/.test(value)) throw Error("Expected a synthetic ID");
		const result = await check(`grep -rFq -- '${value}' .; echo $?`);
		if (!["0", "1"].includes(result)) throw Error("Note audit failed");
		return result === "0";
	});
}
