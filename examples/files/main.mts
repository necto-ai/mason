import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, type EntryRecord } from "../../packages/mason-core/index.ts";

// The deployment mounts its shared directory at /files on the execution device.
// This temporary directory stands in for that mount and for the embedder's file backend.
const files = await mkdtemp(join(tmpdir(), "mason-shared-files-"));
const home = await mkdtemp(join(tmpdir(), "mason-shared-home-"));
const bash = (command: string) => ({
	call: "codemode",
	arguments: {
		code: `const result = await tools.bash(${JSON.stringify({ command })});
if (result.exitCode !== 0) throw new Error(result.output || "bash failed");
return result.output;`,
	},
});
const answerText = (entry: EntryRecord | undefined) => {
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return undefined;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
};
const resolveSharedFile = (link: string, shared: string) => join(shared, link.replace(/^\/files\//, ""));

await mkdir(join(files, "inbox"), { recursive: true });
await writeFile(join(files, "inbox", "input.txt"), "measurements\n");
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
});
const contextWithDeadline: Context = { ...context, abortSignal: AbortSignal.timeout(10_000) };
try {
	const submission = await agent.submit("Read /files/inbox/input.txt and write /files/outbox/note.txt", "followUp");
	assert.equal((await submission.wait(contextWithDeadline)).status, "done");
	const entries = await agent.entries();
	assert.equal(answerText(entries.at(-1)), answer);
	const path = resolveSharedFile("/files/outbox/note.txt", files);
	assert.equal(await readFile(path, "utf8"), "measurements\n");
	await rm(path);
	assert.equal(answerText((await agent.entries()).at(-1)), answer);
	console.log("shared file copied through bash; the transcript kept [Note](/files/outbox/note.txt)");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
	await rm(files, { recursive: true, force: true });
}
