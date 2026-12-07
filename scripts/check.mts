import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createAgent, ToolResultEntry } from "../packages/mason-core/index.ts";

const readProfile = `
if (!(await searchTools("read")).some((tool) => tool.name === "read")) {
	throw new Error("read was not discoverable");
}
return await tools.read({ path: ".mason/memory/profile.md" });`;

const home = await mkdtemp(join(tmpdir(), "mason-check-"));
const memoryRoot = join(home, "agent", "workspace", ".mason", "memory");
const profile = join(memoryRoot, "profile.md");
const { agent } = await createAgent({
	home,
	faux: [
		...Array.from({ length: 5 }, () => ({ call: "codemode", arguments: { code: readProfile } })),
		"I read the profile.",
		{ call: "tool_search", arguments: { query: "write", limit: 1 } },
		{ call: "write", arguments: { path: ".mason/memory/profile.md", content: "They build boats with oak keels.\n" } },
		"I updated the profile.",
		"The person builds boats.",
	],
	storage: "memory",
});
try {
	const initial = await agent.conversation.agent(context);
	if (initial.tools.map((tool) => tool.name).join(",") !== "tool_search,codemode") {
		throw new Error("expected only tool_search and codemode to be offered initially");
	}
	await mkdir(memoryRoot, { recursive: true });
	await writeFile(profile, "They are a boat builder.\n");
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
		throw new Error("read did not run");
	}
	if ((await agent.conversation.agent(context)).tools.some((tool) => tool.name === "read")) {
		throw new Error("a Code Mode call must not add read to the model's tools");
	}
	await agent.conversation.submit(
		{
			type: "write",
			entry: { kind: "check.padding", model: [{ role: "user", content: "padding ".repeat(15_000), timestamp: 1 }] },
		},
		context,
	);
	await agent.dream(context);
	await agent.conversation.waitForIdle(context);
	await agent.compact(context);
	await agent.conversation.waitForIdle(context);
	const compacted = await agent.entries();
	const dream = compacted.find((entry) => entry.kind === "mason.dream");
	if (
		dream === undefined ||
		!JSON.stringify(dream.data).includes('"outcome":"dreamed"') ||
		!compacted.some((entry) => entry.kind === "pi.compaction" && entry.id > dream.id) ||
		!(await readFile(profile, "utf8")).includes("oak keels")
	) {
		throw new Error("dreaming or compaction did not complete");
	}
	console.log("dream: wrote profile.md; compaction: summarized the transcript");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}

await import("../examples/delegate/main.mts");
