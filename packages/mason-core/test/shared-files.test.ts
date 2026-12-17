import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook, ToolResultEntry } from "@earendil-works/pi-durable";
import { type AgentOptions, createAgent, type EntryRecord } from "../index.ts";
import { bash } from "./codemode.ts";

const ctx = () => ({ ...context, abortSignal: AbortSignal.timeout(20_000) });
function assistantText(entry: EntryRecord | undefined) {
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return undefined;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
}

test("the public agent exposes no file API and opens no file store", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-no-files-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	// @ts-expect-error files was removed from AgentOptions.
	const options: AgentOptions = { home, faux: true, files: { maxFileBytes: 1, retentionDays: 0 } };
	const { agent } = await createAgent(options);
	try {
		// @ts-expect-error Agent exposes no files property.
		assert.equal(agent.files, undefined);
	} finally {
		await agent.close();
	}
	assert.deepEqual(await readdir(join(home, "agent", "workspace")), []);
	assert.ok(!(await readdir(join(home, "service", "data"))).includes("files.sqlite"));
});

test("file markers in submissions and answers are ordinary text", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-marker-text-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	let modelInput: unknown;
	const inspect = defineExtension({
		name: "inspect-file-text",
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					const message = messages.at(-1);
					if (message?.role === "user") modelInput = message.content;
					return undefined;
				},
			}),
		],
	});
	const raw = "Keep [file:aabbccdd-1234-4123-8123-123456789abc] and [file:out/result.bin] as text.";
	const answer = "Done [file:out/result.bin]";
	const { agent } = await createAgent({ home, faux: [answer], extensions: [inspect] });
	try {
		const submission = await agent.submit(raw, "followUp");
		assert.equal((await submission.wait(ctx())).status, "done");
		assert.equal(modelInput, raw);
		const entries = await agent.entries();
		assert.equal(assistantText(entries.at(-1)), answer);
		const watch = await agent.watch(ctx());
		assert.deepEqual(watch.value.entries, entries);
		await watch.stop();
	} finally {
		await agent.close();
	}
	const workspace = await readdir(join(home, "agent", "workspace"));
	assert.ok(!workspace.includes("inbox") && !workspace.includes("out"));
	assert.ok(!(await readdir(join(home, "service", "data"))).includes("files.sqlite"));
});

test("shared files travel through bash and stay canonical Markdown links in the transcript", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-shared-home-"));
	const files = await mkdtemp(join(tmpdir(), "mason-shared-files-"));
	t.after(async () => {
		await rm(home, { recursive: true, force: true });
		await rm(files, { recursive: true, force: true });
	});
	await mkdir(join(files, "inbox"), { recursive: true });
	await writeFile(join(files, "inbox", "input.txt"), "inbound bytes\n");
	let modelInput: unknown;
	const inspect = defineExtension({
		name: "inspect-shared-request",
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					const message = messages.at(-1);
					if (message?.role === "user") modelInput = message.content;
					return undefined;
				},
			}),
		],
	});
	const message = "Read /files/inbox/input.txt and write /files/outbox/note.txt";
	const answer = "[Note](/files/outbox/note.txt)";
	const { agent } = await createAgent({
		home,
		faux: [
			bash(`cat ${JSON.stringify(join(files, "inbox", "input.txt"))}`),
			bash(
				`mkdir -p ${JSON.stringify(join(files, "outbox"))} && cp ${JSON.stringify(join(files, "inbox", "input.txt"))} ${JSON.stringify(join(files, "outbox", "note.txt"))}`,
			),
			answer,
		],
		extensions: [inspect],
	});
	try {
		const watch = await agent.watch(ctx());
		const seen = Promise.withResolvers<string>();
		watch.start(async (call) => {
			if (call.kind === "value" && assistantText(call.value.entries.at(-1)) === answer) seen.resolve(answer);
		});
		const submission = await agent.submit(message, "followUp");
		assert.equal((await submission.wait(ctx())).status, "done");
		assert.equal(await seen.promise, answer);
		assert.equal(modelInput, message);
		const entries = await agent.entries();
		assert.equal(assistantText(entries.at(-1)), answer);
		assert.deepEqual(watch.value.entries, entries);
		assert.ok(
			entries.some((entry) => ToolResultEntry.is(entry) && JSON.stringify(entry.model).includes("inbound bytes")),
		);
		assert.equal(await readFile(join(files, "outbox", "note.txt"), "utf8"), "inbound bytes\n");
		assert.ok(!(await readdir(join(home, "service", "data"))).includes("files.sqlite"));

		await rename(join(files, "outbox", "note.txt"), join(files, "outbox", "renamed.txt"));
		assert.deepEqual(await agent.entries(), entries);
		assert.equal(assistantText(watch.value.entries.at(-1)), answer);
		await watch.stop();
		await rm(join(files, "outbox"), { recursive: true, force: true });
		assert.deepEqual(await agent.entries(), entries);
	} finally {
		await agent.close();
	}
	const { agent: reopened } = await createAgent({ home, faux: true });
	try {
		const entries = await reopened.entries();
		assert.equal(assistantText(entries.at(-1)), answer);
		const watch = await reopened.watch(ctx());
		assert.deepEqual(watch.value.entries, entries);
		await watch.stop();
	} finally {
		await reopened.close();
	}
});
