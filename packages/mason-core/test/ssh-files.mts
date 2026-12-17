import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { exportBytes, stageFile } from "../src/files/file-device.ts";

// Use a loopback OpenSSH fixture with a trusted host key. The daemon and PATH are those of the fixture host.
const [config, host] = process.argv.slice(2);
assert.ok(config && host, "Usage: node test/ssh-files.mts <ssh-config> <host-alias>");
const connection = new Connection({ command: ["ssh", "-F", config, "-T", "--", host, localDaemon()] });
const ctx = { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(90_000) };
const env = new RemoteExecutionEnv({ connection, id: "pi-env:ssh-loopback", cwd: "/" });
let workspace: string | undefined;
try {
	workspace = getOrThrow(await env.createTempDir("mason-ssh-files-", ctx));
	env.cwd = workspace;
	const size = 25 * 1024 * 1024;
	const bytes = new Uint8Array(size).map((_, i) => i % 251);
	const id = "11111111-1111-4111-8111-111111111111";
	const staged = await stageFile(
		env,
		{ id, name: "../test .bin", mediaType: "application/octet-stream", bytes, size },
		ctx,
	);
	assert.equal(staged, `${workspace}/inbox/${id}/test_.bin`);
	assert.deepEqual(new Uint8Array(getOrThrow(await env.readBinaryFile(staged, ctx))), bytes);
	getOrThrow(await env.createDir("out", undefined, ctx));
	getOrThrow(await env.renameFile(staged, "out/result", ctx));
	assert.deepEqual(new Uint8Array((await exportBytes(env, "out/result", size, ctx))!), bytes);
	assert.equal(await exportBytes(env, "out/result", size - 1, ctx), undefined);
	getOrThrow(await env.exec(["ln", "-s", "result", "out/link"], undefined, ctx));
	assert.equal(await exportBytes(env, "out/link", size, ctx), undefined);
	console.log("SSH-backed Pi ExecutionEnv: staged and exported 25 MiB; refused over-limit and symlink targets");
} finally {
	if (workspace) await env.remove(workspace, { recursive: true, force: true }, BACKGROUND_CONTEXT);
	connection.close();
}
