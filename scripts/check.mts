import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createAgent, ToolResultEntry } from "../packages/mason-core/index.ts";

const bash = (command: string) => ({
	call: "codemode",
	arguments: {
		code: `const result = await tools.bash(${JSON.stringify({ command })});
if (result.exitCode !== 0) throw new Error(result.output || "bash failed");
return result.output;`,
	},
});
const readProfile = bash("cat ../profile.md");

const home = await mkdtemp(join(tmpdir(), "mason-check-"));
const { agent } = await createAgent({
	home,
	faux: [
		...Array.from({ length: 5 }, () => readProfile),
		"I read the profile.",
		readProfile,
		bash("echo 'They build boats with oak keels.' > ../profile.md"),
		"I updated the profile.",
		"The person builds boats.",
	],
	storage: "memory",
});
try {
	const initial = await agent.conversation.agent(context);
	if (initial.tools.map((tool) => tool.name).join(",") !== "codemode") {
		throw new Error("expected only codemode to be offered initially");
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
		throw new Error("profile not read");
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
		!(await readFile(join(home, "agent", "profile.md"), "utf8")).includes("oak keels")
	) {
		throw new Error("dream or compaction did not complete");
	}
	console.log("dream: wrote profile.md; compaction: summarized the transcript");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}

await import("../examples/delegate/main.mts");
