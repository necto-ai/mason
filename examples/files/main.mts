import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { createAgent } from "../../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-files-"));
const workspace = join(home, "agent", "workspace");
const bytes = new Uint8Array([0, 255, 42]);
const modelRead = Promise.withResolvers<void>();
const { agent } = await createAgent({
	home,
	faux: ["Done: [file:out/result.bin]"],
	extensions: [
		defineExtension({
			name: "scripted-file-reader",
			hooks: [
				hook(GenerationTask, {
					async beforeRequest({ messages }) {
						try {
							const message = messages.at(-1);
							assert.equal(message?.role, "user");
							const path = /Receive (.+)$/.exec(String(message.content))?.[1];
							assert.ok(path?.startsWith(`${workspace}/inbox/`));
							const { readFile } = await import("node:fs/promises");
							assert.deepEqual(new Uint8Array(await readFile(path!)), bytes);
							modelRead.resolve();
						} catch (error) {
							modelRead.reject(error);
						}
						return undefined;
					},
				}),
			],
		}),
	],
});
try {
	await writeFile(join(workspace, "out", "result.bin"), bytes);
	const uploaded = await agent.files.put({ name: "../example.bin", bytes });
	const watch = await agent.watch({ ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(10_000) });
	const ready = Promise.withResolvers<string>();
	watch.start(async (frame) => {
		if (frame.kind !== "value") return;
		for (const entry of frame.value.entries) {
			const message = entry.model?.[0];
			if (message?.role !== "assistant") continue;
			const id = message.content
				.find((part) => part.type === "text")
				?.text.match(/^Done: \[file:([\da-f-]{36})\]$/)?.[1];
			if (id) ready.resolve(id);
		}
	});
	void watch.closed.then(() => ready.reject(new Error("No downloadable file on the watch")));
	const submission = await agent.submit(`Receive [file:${uploaded.id}]`, "followUp");
	await modelRead.promise;
	assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
	const id = await ready.promise;
	assert.deepEqual((await agent.files.get(id)).bytes, bytes);
	assert.deepEqual(await agent.entries(), watch.value.entries);
	await watch.stop();
	console.log("uploaded bytes reached the model; watch and entries showed the same downloadable snapshot");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
