import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgent, type FauxStep, type SshDeviceOptions, ToolResultEntry, UserEntry } from "../index.ts";

// The device is a rootless Podman container started by podman-device.sh. `workspaceDir` is the path inside it;
// `$fixture/workspace` is the only directory the container and the host share, and `$fixture/host` is Mason's home,
// which is never mounted into it.
const [fixture, portText, container] = process.argv.slice(2);
assert.ok(fixture && portText && container, "Usage: node podman-device.mts <fixture> <port> <container>");
const ssh: SshDeviceOptions = {
	host: "127.0.0.1",
	port: Number(portText),
	user: "root",
	identityFile: join(fixture, "client"),
	knownHostsFile: join(fixture, "known_hosts"),
	hostKeyAlias: "mason-podman",
	workspaceDir: "/workspace",
};
const home = join(fixture, "host");
const hostWorkspace = join(home, "agent", "workspace");
const shared = join(fixture, "workspace");
// Absolute and in the host fixture: a fallback would create it, a command on the device cannot.
const leaked = join(fixture, "host-leak");
const uploadBytes = Uint8Array.from({ length: 1024 }, (_, i) => i % 251);

const open = (steps: readonly FauxStep[]) => createAgent({ home, ssh, faux: steps, revise: false });

async function submit(agent: Awaited<ReturnType<typeof open>>["agent"], text: string) {
	const submission = await agent.submit(text, "followUp");
	assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
}

/** The tool result of the turn just run, so an earlier turn cannot satisfy a later assertion. */
async function lastToolResult(agent: Awaited<ReturnType<typeof open>>["agent"]) {
	return JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1));
}

// One scripted turn on the device. Every file it writes is visible through the shared mount, so the host can read
// what the container saw: its own OS, its own HOME, the container marker, its working directory, and whether Mason's
// home is reachable from there.
const inspect: FauxStep = {
	call: "bash",
	arguments: {
		command: [
			". /etc/os-release",
			'printf "%s\\n" "$PRETTY_NAME"',
			'printf "%s" "$PRETTY_NAME" > device.txt',
			'printf "%s" "$HOME" > home.txt',
			"test -f /run/.containerenv && printf container > marker.txt",
			'printf "%s" "$(pwd)" > cwd.txt',
			`test -e '${home}' && printf visible > host-visible.txt`,
		].join("; "),
	},
};

// A scripted turn, then an upload staged into the device workspace through the same connection.
const first = await open([inspect, "Finished", "Finished"]);
let staged: string;
try {
	await submit(first.agent, "Describe this device");
	const upload = await first.agent.files.put({ name: "a.bin", bytes: uploadBytes, mediaType: "application/x-test" });
	staged = upload.id;
	await submit(first.agent, `[file:${upload.id}] Keep this.`);
	// The upload crossed the connection: the host sees the same bytes it put in, not just a name.
	assert.deepEqual(await readdir(join(shared, "inbox", upload.id)), ["a.bin"]);
	assert.deepEqual(new Uint8Array(await readFile(join(shared, "inbox", upload.id, "a.bin"))), uploadBytes);
} finally {
	await first.agent.close();
}

// The tool ran inside the container: Ubuntu's os-release, the container marker, root's home, the device workspace.
assert.match(await readFile(join(shared, "device.txt"), "utf8"), /^Ubuntu 24\.04/);
assert.equal(await readFile(join(shared, "marker.txt"), "utf8"), "container");
assert.equal(await readFile(join(shared, "home.txt"), "utf8"), "/root");
assert.equal(await readFile(join(shared, "cwd.txt"), "utf8"), "/workspace");
// It could not see Mason's home, and nothing landed in the host's own agent workspace.
assert.equal(existsSync(join(shared, "host-visible.txt")), false);
await assert.rejects(readFile(join(hostWorkspace, "device.txt"), "utf8"), /ENOENT/);
await assert.rejects(readFile(join(hostWorkspace, "marker.txt"), "utf8"), /ENOENT/);
// Durable state is the host's: the conversation database is in the home, and the Shared directory holds no sqlite.
assert.equal(existsSync(join(home, "service", "data", "agent.sqlite")), true);
assert.deepEqual(
	(await readdir(shared)).filter((name) => name.endsWith(".sqlite")),
	[],
);

// The device itself finds the staged inode: it reads the same digest the host computed, so the bytes crossed the
// connection rather than only the host's side of the mount.
const digest = createHash("sha256").update(uploadBytes).digest("hex");
const verify: FauxStep = {
	call: "bash",
	arguments: {
		command: `test -f /workspace/inbox/${staged}/a.bin && sha256sum /workspace/inbox/${staged}/a.bin`,
	},
};
const second = await open([verify, "Finished"]);
try {
	await submit(second.agent, "Confirm the upload is here.");
	assert.match(await lastToolResult(second.agent), new RegExp(digest));
} finally {
	await second.agent.close();
}

// Interruption: the endpoint is gone, so the tool reports the device unavailable and runs nothing locally.
execFileSync("podman", ["stop", "--time", "1", container], { timeout: 60_000, stdio: "ignore" });
const offline: FauxStep = { call: "bash", arguments: { command: `printf leaked > ${leaked}`, timeout: 5 } };
const third = await open([offline, "Finished"]);
try {
	await submit(third.agent, "Try it once more");
	const last = await lastToolResult(third.agent);
	assert.match(last, /SSH execution environment unavailable/);
	assert.doesNotMatch(last, /leaked|Command timed out/);
	assert.equal(existsSync(leaked), false);
	// The same home after the interruption still has the whole conversation, device answer included.
	const entries = await third.agent.entries();
	const answer = JSON.stringify(entries);
	assert.match(answer, /Describe this device/);
	assert.match(answer, /Confirm the upload is here\./);
	assert.match(answer, /Ubuntu 24\.04/);
	assert.ok(entries.filter(UserEntry.is).length >= 4);
} finally {
	await third.agent.close();
}

console.log(
	"Podman device: tools ran in an Ubuntu 24.04 container behind the explicit endpoint, the upload staged there, durable state stayed in the host home, and an interrupted device neither fell back to the host nor lost the conversation",
);
