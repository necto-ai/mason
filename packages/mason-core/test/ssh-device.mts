import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgent, type FauxStep, type SshDeviceOptions, ToolResultEntry } from "../index.ts";

const fixture = process.argv[2];
assert.ok(fixture, "Usage: node ssh-device.mts <fixture directory>");
const ssh: SshDeviceOptions = {
	host: "mason-fixture",
	hostKeyAlias: "mason-fixture",
	configFile: join(fixture, "ssh_config"),
	knownHostsFile: join(fixture, "known_hosts"),
	workspaceDir: join(fixture, "workspace"),
};

async function run(suffix: string, device: SshDeviceOptions, step: FauxStep) {
	const home = join(fixture, `host-${suffix}`);
	const { agent } = await createAgent({ home, ssh: device, faux: [step, "Finished"], revise: false });
	try {
		const submission = await agent.submit("Run one workspace tool", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		return JSON.stringify((await agent.entries()).filter(ToolResultEntry.is));
	} finally {
		await agent.close();
	}
}

await run("healthy", ssh, { call: "bash", arguments: { command: 'printf "%s" "$HOME" > from-device' } });
assert.equal(await readFile(join(ssh.workspaceDir, "from-device"), "utf8"), join(fixture, "device-home"));
await assert.rejects(readFile(join(fixture, "host-healthy", "agent", "workspace", "from-device")), /ENOENT/);

const slow = createServer((socket) => socket.resume());
await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
try {
	const address = slow.address();
	assert.ok(address && typeof address !== "string");
	const result = await run(
		"timeout",
		{ ...ssh, port: address.port },
		{
			call: "bash",
			arguments: { command: "echo unexpected", timeout: 1 },
		},
	);
	assert.match(result, /SSH execution environment unavailable/);
	assert.doesNotMatch(result, /unexpected|Command timed out/);
} finally {
	await new Promise<void>((resolve) => slow.close(() => resolve()));
}
console.log("Mason SSH startup: remote bash used the configured workspace; SSH handshake timeout did not fall back");
