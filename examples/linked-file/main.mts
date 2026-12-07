import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../../packages/mason-core/index.ts";

// Fake source: only the consumer has a source connection and its authorization.
const source = { objects: new Map([["object-1", "hello"]]), canRead: true };
async function openAtSource(key: string) {
	const object = source.objects.get(key);
	if (!source.canRead || object === undefined) throw new Error("Source refused access");
	return object;
}

const home = await mkdtemp(join(tmpdir(), "mason-linked-file-"));
try {
	const { agent } = await createAgent({ home, faux: true });
	let id: string;
	try {
		({ id } = await agent.files.link({ source: "object-1", name: "hello.txt", mediaType: "text/plain", size: 5 }));
	} finally {
		await agent.close();
	}
	const reopened = (await createAgent({ home, faux: true })).agent;
	try {
		const file = await reopened.files.resolve(id);
		assert.equal(file.kind, "link");
		assert.equal(await file.open(openAtSource), "hello");
		source.canRead = false;
		await assert.rejects(file.open(openAtSource), { code: "unavailable" });
		console.log("linked ID survived restart; the source opened it directly and enforced revocation");
	} finally {
		await reopened.close();
	}
} finally {
	await rm(home, { recursive: true, force: true });
}
