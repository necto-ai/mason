import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createAgent, type FauxStep, type SshDeviceOptions, ToolResultEntry, UserEntry } from "../index.ts";
import { script } from "./codemode.ts";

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
const leaked = join(fixture, "host-leak");
const uploadBytes = Uint8Array.from({ length: 1024 }, (_, i) => i % 251);

const bash = (command: string, options: { readonly timeout?: number } = {}): FauxStep =>
	script(`const result = await tools.bash(${JSON.stringify({ command, ...options })}); return result.output;`);

const open = (steps: readonly FauxStep[]) => createAgent({ home, ssh, faux: steps, dreaming: false });

async function submit(agent: Awaited<ReturnType<typeof open>>["agent"], text: string) {
	const submission = await agent.submit(text, "followUp");
	assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
}

async function lastToolResult(agent: Awaited<ReturnType<typeof open>>["agent"]) {
	return JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1));
}

const inspect = bash(
	[
		". /etc/os-release",
		"echo device-memory > agent/profile.md",
		'printf "%s\\n" "$PRETTY_NAME"',
		'printf "%s" "$PRETTY_NAME" > device.txt',
		'printf "%s" "$HOME" > home.txt',
		"test -f /run/.containerenv && printf container > marker.txt",
		'printf "%s" "$(pwd)" > cwd.txt',
		`test -e '${home}' && printf visible > host-visible.txt`,
	].join("; "),
);

const first = await open([inspect, "Finished", "Finished"]);
let staged: string;
try {
	await submit(first.agent, "Describe this device");
	const upload = await first.agent.files.put({ name: "a.bin", bytes: uploadBytes, mediaType: "application/x-test" });
	staged = upload.id;
	await submit(first.agent, `[file:${upload.id}] Keep this.`);
	assert.deepEqual(await readdir(join(shared, "inbox", upload.id)), ["a.bin"]);
	assert.deepEqual(new Uint8Array(await readFile(join(shared, "inbox", upload.id, "a.bin"))), uploadBytes);
} finally {
	await first.agent.close();
}

assert.match(await readFile(join(shared, "device.txt"), "utf8"), /^Ubuntu 24\.04/);
assert.equal(await readFile(join(shared, "marker.txt"), "utf8"), "container");
assert.equal(await readFile(join(home, "agent", "profile.md"), "utf8"), "device-memory\n");
assert.equal(await readFile(join(shared, "home.txt"), "utf8"), "/root");
assert.equal(await readFile(join(shared, "cwd.txt"), "utf8"), "/workspace");
assert.equal(existsSync(join(shared, "host-visible.txt")), false);
await assert.rejects(readFile(join(hostWorkspace, "device.txt"), "utf8"), /ENOENT/);
await assert.rejects(readFile(join(hostWorkspace, "marker.txt"), "utf8"), /ENOENT/);
assert.equal(existsSync(join(home, "service", "data", "agent.sqlite")), true);
assert.deepEqual(
	(await readdir(shared)).filter((name) => name.endsWith(".sqlite")),
	[],
);

const digest = createHash("sha256").update(uploadBytes).digest("hex");
const verify = bash(`test -f /workspace/inbox/${staged}/a.bin && sha256sum /workspace/inbox/${staged}/a.bin`);
const interrupt = bash(`printf started > in-flight; sleep 40; printf leaked > '${leaked}'`, { timeout: 45 });
const second = await open([verify, "Finished", interrupt, "Finished"]);
try {
	await submit(second.agent, "Confirm the upload is here.");
	assert.match(await lastToolResult(second.agent), new RegExp(digest));
	const submission = await second.agent.submit("Wait on the device", "followUp");
	const deadline = AbortSignal.timeout(10_000);
	while (!existsSync(join(shared, "in-flight"))) await delay(50, undefined, { signal: deadline });
	execFileSync("podman", ["stop", "--time", "1", container], { timeout: 15_000, stdio: "ignore" });
	assert.equal(
		(await submission.wait(withAbortSignal(AbortSignal.timeout(15_000), BACKGROUND_CONTEXT))).status,
		"done",
	);
	const result = await lastToolResult(second.agent);
	assert.match(result, /SSH execution environment unavailable/);
	assert.doesNotMatch(result, /Command timed out|127\.0\.0\.1/);
	assert.equal(existsSync(leaked), false);
} finally {
	await second.agent.close();
}

const offline = bash(`printf leaked > ${leaked}`, { timeout: 5 });
const third = await open([offline, "Finished"]);
try {
	await submit(third.agent, "Try it once more");
	const last = await lastToolResult(third.agent);
	assert.match(last, /SSH execution environment unavailable/);
	assert.doesNotMatch(last, /leaked|Command timed out/);
	assert.equal(existsSync(leaked), false);
	const entries = await third.agent.entries();
	const answer = JSON.stringify(entries);
	assert.match(answer, /Describe this device/);
	assert.match(answer, /Confirm the upload is here\./);
	assert.match(answer, /Ubuntu 24\.04/);
	assert.match(answer, /Wait on the device/);
	assert.ok(entries.filter(UserEntry.is).length >= 5);
} finally {
	await third.agent.close();
}

console.log(
	"Podman device: remote cwd and upload verified; a mid-command stop and offline reopen reported unavailability, with host state intact and no host fallback",
);
