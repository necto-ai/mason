import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createAgent, type FauxStep, type SshDeviceOptions, ToolResultEntry } from "../index.ts";

const [fixture, port, user] = process.argv.slice(2);
assert.ok(fixture && port && user, "Usage: node ssh-device.mts <fixture directory> <port> <user>");
assert.equal(process.env.MASON_SSH_TEST_DUMMY, "host-only-fixture-value");
const ssh: SshDeviceOptions = {
	host: "127.0.0.1",
	port: Number(port),
	user,
	identityFile: join(fixture, "client"),
	hostKeyAlias: "mason-fixture",
	knownHostsFile: join(fixture, "known_hosts"),
	workspaceDir: join(fixture, "workspace"),
};

async function run(suffix: string, device: SshDeviceOptions, step: FauxStep) {
	const home = join(fixture, `host-${suffix}`);
	const { agent } = await createAgent({
		home,
		ssh: device,
		faux: [step, "Finished"],
		dreaming: false,
		tools: { maxDeclared: 12 },
	});
	try {
		const submission = await agent.submit("Run one workspace tool", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
	} finally {
		await agent.close();
	}
	const reopened = await createAgent({ home, ssh: device, faux: true, dreaming: false });
	try {
		return JSON.stringify((await reopened.agent.entries()).filter(ToolResultEntry.is));
	} finally {
		await reopened.agent.close();
	}
}

await run("healthy", ssh, {
	call: "bash",
	arguments: {
		command: 'if printenv MASON_SSH_TEST_DUMMY >/dev/null; then exit 1; fi; printf "%s" "$HOME" > from-device',
	},
});
assert.equal(await readFile(join(ssh.workspaceDir, "from-device"), "utf8"), join(fixture, "device-home"));
await assert.rejects(readFile(join(fixture, "host-healthy", "agent", "workspace", "from-device")), /ENOENT/);
assert.match(
	await run("ordinary-error", ssh, { call: "read", arguments: { path: "missing-file.txt" } }),
	/no such file/i,
);
assert.match(
	await run("command-timeout", ssh, { call: "bash", arguments: { command: "sleep 3", timeout: 1 } }),
	/Command timed out/,
);

const refusedSteps: readonly Exclude<FauxStep, string>[] = [
	{ call: "bash", arguments: { command: "echo must-not-run" } },
	{ call: "read", arguments: { path: "from-device" } },
	{ call: "write", arguments: { path: "refused", content: "must-not-write" } },
	{
		call: "edit",
		arguments: {
			path: "from-device",
			edits: [{ oldText: join(fixture, "device-home"), newText: "must-not-write" }],
		},
	},
];
for (const name of ["missing", "changed"]) {
	const device = { ...ssh, knownHostsFile: join(fixture, `${name}_known_hosts`) };
	for (const step of refusedSteps) {
		const result = await run(`${name}-${step.call}`, device, step);
		assert.match(result, /SSH execution environment unavailable/);
		assert.doesNotMatch(result, /known_hosts|host key|mason-fixture|127\.0\.0\.1|must-not-run|must-not-write/i);
	}
}
await assert.rejects(readFile(join(ssh.workspaceDir, "refused")), /ENOENT/);
assert.equal(await readFile(join(ssh.workspaceDir, "from-device"), "utf8"), join(fixture, "device-home"));

// A server that accepts TCP but never completes SSH lets us abort during the real platform probe.
const sockets = new Set<Socket>();
const slow = createServer((socket) => {
	sockets.add(socket);
	socket.once("close", () => sockets.delete(socket));
});
await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
const releaseProbe = () => {
	if (slow.listening) slow.close();
	for (const socket of sockets) socket.destroy();
};
try {
	const address = slow.address();
	assert.ok(address && typeof address !== "string");
	const { agent } = await createAgent({
		home: join(fixture, "host-abort"),
		ssh: { ...ssh, port: address.port },
		tools: { maxDeclared: 12 },
		faux: [{ call: "bash", arguments: { command: "echo must-not-run" } }, "Finished"],
		dreaming: false,
	});
	try {
		const signal = AbortSignal.timeout(10_000);
		const connected = once(slow, "connection", { signal });
		const submission = await agent.submit("Cancel during startup", "followUp");
		await connected;
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		const abort = agent.conversation.abort(context);
		if (await Promise.race([abort.then(() => false), delay(250, true)])) {
			console.log("Startup cancellation was pending until the fixture released the SSH handshake");
		}
		releaseProbe();
		await abort;
		assert.notEqual((await submission.wait(context)).status, "done");
		const result = JSON.stringify((await agent.entries()).filter(ToolResultEntry.is));
		assert.match(result, /Tool bash was aborted/);
		assert.doesNotMatch(result, /SSH execution environment unavailable|must-not-run/);
	} finally {
		releaseProbe();
		await agent.close();
	}
} finally {
	releaseProbe();
}
console.log("Mason SSH: workspace and environment stayed on their sides; pins and real tool errors were checked");
