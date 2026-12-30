import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
	createAgent,
	type FauxStep,
	openSkillLibrary,
	SkillProposalEntry,
	type SshDeviceOptions,
	ToolResultEntry,
} from "../index.ts";
import { chatFixture, reply, systemPrompt } from "./chat-fixture.ts";

const bash = (command: string, options: { readonly timeout?: number } = {}): FauxStep => ({
	call: "bash",
	arguments: { command, ...options },
});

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
	});
	try {
		const submission = await agent.submit("Run one workspace tool", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
	} finally {
		await agent.close();
	}
	const reopened = await createAgent({ home, ssh: device, faux: true });
	try {
		return JSON.stringify((await reopened.agent.entries()).filter(ToolResultEntry.is));
	} finally {
		await reopened.agent.close();
	}
}

const host = join(fixture, "host-memory");
const deviceAgent = join(ssh.workspaceDir, "agent");
await mkdir(join(host, "agent"), { recursive: true });
await writeFile(join(host, "agent", "profile.md"), "host-only-profile");
const prompts: string[] = [];
const cleanup: (() => void)[] = [];
await chatFixture(
	{
		after: (fn) => {
			cleanup.push(fn as () => void);
		},
	},
	host,
	(body, res) => {
		prompts.push(systemPrompt(body));
		reply(res, prompts.length === 2 ? bash("echo device-updated > agent/profile.md") : "ok");
	},
);
try {
	const open = () => createAgent({ home: host, ssh });
	let { agent } = await open();
	const ask = async () =>
		assert.equal((await (await agent.submit("check", "followUp")).wait(BACKGROUND_CONTEXT)).status, "done");
	try {
		await ask();
		assert.doesNotMatch(prompts[0]!, /<memory>|host-only-profile/);
		await mkdir(join(deviceAgent, "skills", "invoices"), { recursive: true });
		await writeFile(
			join(deviceAgent, "skills", "invoices", "SKILL.md"),
			"---\ndescription: Check invoices\n---\nDo not preload me",
		);
		await writeFile(join(deviceAgent, "profile.md"), "device-profile");
		await ask();
		assert.match(prompts[1]!, /device-profile/);
		assert.match(prompts[1]!, /agent\/skills\/invoices\/SKILL.md/);
		assert.doesNotMatch(prompts[1]!, /Do not preload me|host-only-profile/);
		assert.equal(prompts[2], prompts[1]); // Memory is cached through the tool round.
		assert.equal((await readFile(join(deviceAgent, "profile.md"), "utf8")).trim(), "device-updated");
	} finally {
		await agent.close();
	}
	({ agent } = await open());
	try {
		await ask();
		assert.match(prompts[3]!, /device-updated/);
		await rename(deviceAgent, join(ssh.workspaceDir, "unmounted"));
		await ask();
		assert.doesNotMatch(prompts[4]!, /<memory>|host-only-profile|device-updated/);
		assert.equal(await readFile(join(host, "agent", "profile.md"), "utf8"), "host-only-profile");
	} finally {
		await agent.close();
	}
} finally {
	for (const close of cleanup) close();
}

// No shared mount and no agent/ directory on this device. The library stays on the service host.
const library = await openSkillLibrary(join(fixture, "library.sqlite"));
try {
	const name = "knots";
	const markdown = "---\nname: knots\ndescription: Check knots.\n---\nCheck the bowline.";
	const { agent } = await createAgent({
		home: join(fixture, "host-author"),
		ssh,
		sharedSkills: library.access("propose"),
		faux: [{ call: "propose_shared_skill", arguments: { name, baseRevision: 0, markdown } }, "done"],
	});
	try {
		await (await agent.submit("Propose", "followUp")).wait(BACKGROUND_CONTEXT);
		const draft = (await agent.entries()).find(SkillProposalEntry.is)?.data;
		assert.equal(draft?.markdown, markdown);
		await library.publish(draft, { approvedBy: "fixture" });
	} finally {
		await agent.close();
	}
	const home = join(fixture, "host-reader");
	const workspaceDir = join(fixture, "reader-workspace");
	await mkdir(workspaceDir);
	const cleanup: (() => void)[] = [];
	const requests: string[] = [];
	await chatFixture(
		{
			after: (fn) => {
				cleanup.push(fn as () => void);
			},
		},
		home,
		(body, res) => {
			requests.push(systemPrompt(body));
			reply(res, requests.length === 1 ? { call: "read_shared_skill", arguments: { name, revision: 1 } } : "done");
		},
	);
	const { agent: reader } = await createAgent({
		home,
		ssh: { ...ssh, workspaceDir },
		sharedSkills: library.access("read"),
	});
	try {
		await (await reader.submit("Read", "followUp")).wait(BACKGROUND_CONTEXT);
		assert.match(requests[0]!, /shared:knots/);
		assert.doesNotMatch(requests[0]!, /bowline|library.sqlite/);
		assert.match(JSON.stringify((await reader.entries()).filter(ToolResultEntry.is)), /Check the bowline/);
		assert.deepEqual(await readdir(workspaceDir), []);
		await assert.rejects(readdir(join(home, "agent")), /ENOENT/);
	} finally {
		await reader.close();
		for (const close of cleanup) close();
	}
} finally {
	await library.close();
}
await run(
	"healthy",
	ssh,
	bash('if printenv MASON_SSH_TEST_DUMMY >/dev/null; then exit 1; fi; printf "%s" "$HOME" > from-device'),
);
assert.equal(await readFile(join(ssh.workspaceDir, "from-device"), "utf8"), join(fixture, "device-home"));
await assert.rejects(readFile(join(fixture, "host-healthy", "agent", "workspace", "from-device")), /ENOENT/);
assert.match(
	await run("ordinary-error", ssh, { call: "read_image", arguments: { path: "missing-file.txt" } }),
	/no such file/i,
);
assert.match(await run("command-timeout", ssh, bash("sleep 3", { timeout: 1 })), /Command timed out/);

const refusedSteps: readonly [string, FauxStep][] = [
	["bash", bash("echo must-not-run")],
	["read_image", { call: "read_image", arguments: { path: "from-device" } }],
];
for (const name of ["missing", "changed"]) {
	const device = { ...ssh, knownHostsFile: join(fixture, `${name}_known_hosts`) };
	for (const [label, step] of refusedSteps) {
		const result = await run(`${name}-${label}`, device, step);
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
		faux: [bash("echo must-not-run"), "Finished"],
	});
	try {
		const signal = AbortSignal.timeout(10_000);
		const connected = once(slow, "connection", { signal });
		const submission = await agent.submit("Cancel during startup", "followUp");
		await connected;
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		// The live memory lookup times out first. Wait until the tool itself is blocked in the SSH handshake.
		while (
			!(await agent.harness.snapshot(LiveDoc, agent.id, context))?.tools?.some((slot) => slot.status === "running")
		)
			await delay(15, undefined, { signal });
		const abort = agent.conversation.abort(context);
		if (await Promise.race([abort.then(() => false), delay(250, true)])) {
			console.log("Startup cancellation was pending until the fixture released the SSH handshake");
		}
		releaseProbe();
		await abort;
		assert.notEqual((await submission.wait(context)).status, "done");
		const result = JSON.stringify((await agent.entries()).filter(ToolResultEntry.is));
		assert.match(result, /aborted/i);
		assert.doesNotMatch(result, /SSH execution environment unavailable|must-not-run/);
	} finally {
		releaseProbe();
		await agent.close();
	}
} finally {
	releaseProbe();
}

const proxy = createServer((client) => {
	const remote = connect(Number(port), "127.0.0.1");
	sockets.add(client);
	client.on("close", () => {
		remote.destroy();
		sockets.delete(client);
	});
	remote.on("close", () => client.destroy());
	client.pipe(remote).pipe(client);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const addr = proxy.address();
assert.ok(addr && typeof addr !== "string");
const box = join(deviceAgent, "inbox");
await mkdir(box, { recursive: true });
await writeFile(join(box, "startup"), "first");
const inboxAgent = await createAgent({
	home: join(fixture, "host-inbox"),
	ssh: { ...ssh, port: addr.port },
	inbox: true,
	faux: ["Received", "Reconnected", "Live"],
});
try {
	for (const [id, response] of [
		["startup", "Received"],
		["offline", "Reconnected"],
		["live", "Live"],
	] as const) {
		if (id === "offline") {
			assert.ok(sockets.size);
			for (const socket of sockets) socket.destroy();
		}
		if (id !== "startup") {
			await writeFile(join(box, ".tmp"), id);
			await rename(join(box, ".tmp"), join(box, id));
		}
		const signal = AbortSignal.timeout(15000);
		while ((await readdir(box)).includes(id) || !JSON.stringify(await inboxAgent.agent.entries()).includes(response))
			await delay(50, undefined, { signal });
	}
} finally {
	await inboxAgent.agent.close();
	proxy.close();
}
console.log("Mason SSH: verified workspace, pins, tool errors and inbox recovery across disconnect");
