import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createAgent, ToolResultEntry } from "../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-check-"));
const { agent } = await createAgent({
	home,
	faux: [
		{ call: "tool_search", arguments: { query: "memory_read" } },
		...Array.from({ length: 5 }, () => ({ call: "memory_read", arguments: { path: "profile.md" } })),
		"I read the profile.",
		{ call: "memory_read", arguments: { path: "profile.md" } },
		{ call: "memory_write", arguments: { path: "profile.md", content: "They build boats with oak keels.\n" } },
		"I updated the profile.",
		"The person builds boats.",
	],
	storage: "memory",
	tools: { maxDeclared: 1 },
});
try {
	const initial = await agent.conversation.agent(context);
	if (initial.tools.length !== 1 || initial.tools[0]?.name !== "tool_search") {
		throw new Error("the initial tool budget must leave tool_search discoverable");
	}
	await writeFile(join(home, "agent", "profile.md"), "They are a boat builder.\n");
	const submission = await agent.submit("hello, who are you?", "followUp");
	const turn = await submission.wait(context);
	const entries = await agent.entries(50);
	console.log(`turn: ${turn.status}`);
	for (const entry of entries) console.log(`  ${entry.kind}`);
	if (turn.status !== "done" || !entries.some((entry) => AssistantEntry.is(entry))) {
		throw new Error(`no answer: ${turn.status}`);
	}
	if (
		!entries.some((entry) => ToolResultEntry.is(entry) && JSON.stringify(entry).includes("They are a boat builder."))
	) {
		throw new Error("memory_read did not run");
	}
	await agent.conversation.submit(
		{
			type: "write",
			entry: { kind: "check.padding", model: [{ role: "user", content: "padding ".repeat(15_000), timestamp: 1 }] },
		},
		context,
	);
	await agent.revise(context);
	await agent.conversation.waitForIdle(context);
	await agent.compact(context);
	await agent.conversation.waitForIdle(context);
	const compacted = await agent.entries();
	const revision = compacted.find((entry) => entry.kind === "mason.revision");
	if (
		revision === undefined ||
		!JSON.stringify(revision.data).includes('"outcome":"revised"') ||
		!compacted.some((entry) => entry.kind === "pi.compaction" && entry.id > revision.id) ||
		!(await readFile(join(home, "agent", "profile.md"), "utf8")).includes("oak keels")
	) {
		throw new Error("revision or compaction did not complete");
	}
	console.log("revision: wrote profile.md; compaction: summarized the transcript");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
