import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
		readProfile,
		"I read the profile.",
		JSON.stringify({
			notes: "They build boats with oak keels.",
			issues: "- Open: confirm the keel material.",
		}),
		"Summary of the early conversation.",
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
	if (turn.status !== "done" || !entries.some((entry) => AssistantEntry.is(entry)))
		throw new Error(`no answer: ${turn.status}`);
	if (
		!entries.some((entry) => ToolResultEntry.is(entry) && JSON.stringify(entry).includes("They are a boat builder."))
	)
		throw new Error("profile not read");
	await agent.conversation.submit(
		{
			type: "write",
			entry: { kind: "check.padding", model: [{ role: "user", content: "padding ".repeat(15_000), timestamp: 1 }] },
		},
		context,
	);
	await agent.compact(context);
	await agent.conversation.waitForIdle(context);
	const compacted = await agent.entries(100);
	if (!compacted.some((entry) => entry.kind === "pi.compaction")) throw new Error("compaction did not commit");
	const agentDir = join(home, "agent");
	const rawFiles = (await readdir(join(agentDir, "log", "raw"))).filter((name) => name.endsWith(".md"));
	if (rawFiles.length !== 1) throw new Error(`expected one raw excerpt, found ${rawFiles.length}`);
	const raw = await readFile(join(agentDir, "log", "raw", rawFiles[0]!), "utf8");
	if (!raw.includes("hello, who are you?")) throw new Error("raw excerpt missed the conversation");
	const logs = (await readdir(join(agentDir, "log"))).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name));
	if (logs.length !== 1) throw new Error(`expected one dated log, found ${logs.length}`);
	const log = await readFile(join(agentDir, "log", logs[0]!), "utf8");
	if (!log.includes("oak keels")) throw new Error("flush notes missing from the log");
	const issues = await readFile(join(agentDir, "issues.md"), "utf8");
	if (!issues.includes("confirm the keel material")) throw new Error("issues.md was not updated");
	const next = await agent.submit("What do you remember?", "followUp");
	if ((await next.wait(context)).status !== "done") throw new Error("next turn failed after compaction");
	console.log("flush: raw log, notes and issues.md written; compaction: summarized the transcript");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}

await import("../examples/delegate/main.mts");
