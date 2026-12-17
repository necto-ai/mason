import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, type FauxStep, ToolResultEntry } from "../../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-dream-"));
const agentDir = join(home, "agent");
await cp(new URL("./skills", import.meta.url), join(agentDir, "skills"), { recursive: true });
await mkdir(join(agentDir, "routines"), { recursive: true });
await cp(new URL("./routines/dream.sh", import.meta.url), join(agentDir, "routines", "dream.sh"));
await writeFile(join(agentDir, "issues.md"), "- Open: boat trailer tire is flat.\n- Settled: keel question.\n");
await writeFile(join(agentDir, "profile.md"), "They sail on weekends.\n");

const bash = (command: string): FauxStep => ({ call: "bash", arguments: { command } });
const steps: FauxStep[] = [
	{ call: "set_routine", arguments: { name: "dream", everySeconds: 60 } },
	bash("cat ../skills/dream/SKILL.md"),
	bash("cat ../issues.md ../profile.md"),
	bash("printf '%s\\n' 'They sail on weekends and race dinghies.' > ../profile.md"),
	bash(
		"mkdir -p ../skills/rigging && printf '%s\\n' '---' 'name: rigging' 'description: Rig a dinghy quickly.' '---' 'Check halyard tension.' > ../skills/rigging/SKILL.md",
	),
	bash("printf '%s\\n' '- Open: replace trailer tire.' > ../issues.md"),
	{ call: "set_routine", arguments: { name: "dream", everySeconds: 0 } },
	"",
];
const { agent } = await createAgent({ home, routines: true, storage: "memory", faux: steps });
try {
	await agent.submit("Schedule the dream routine.", "followUp");
	const signal = AbortSignal.timeout(5_000);
	while (!(await readFile(join(agentDir, "profile.md"), "utf8")).includes("race dinghies"))
		await delay(20, undefined, { signal });
	await agent.conversation.waitForIdle(context);
	const entries = await agent.entries(200);
	assert.ok(
		entries.some(
			(entry) => entry.kind === "mason.service-events" && JSON.stringify(entry).includes('"kind":"dream"'),
		),
	);
	assert.ok(
		entries
			.filter((entry) => entry.kind.startsWith("mason."))
			.every((entry) => entry.kind === "mason.service-events"),
	);
	const watch = await agent.watch();
	assert.ok(!Object.keys(watch.value.docs["pi.live"] ?? {}).some((key) => /dream/i.test(key)));
	await watch.stop();
	const children = await agent.conversation.commit(
		(tx) => tx.scanConversations({ ownerConversationId: agent.id }, 10),
		context,
	);
	assert.equal(children.items.length, 0);
	assert.match(await readFile(join(agentDir, "issues.md"), "utf8"), /replace trailer tire/);
	assert.doesNotMatch(await readFile(join(agentDir, "issues.md"), "utf8"), /keel question/);
	assert.match(await readFile(join(agentDir, "skills", "rigging", "SKILL.md"), "utf8"), /halyard tension/);
	assert.match(await readFile(join(home, "agent", "routines", "dream.sh"), "utf8"), /"kind":"dream"/);
	const stopped = entries
		.filter(ToolResultEntry.is)
		.map((entry) => entry.model?.[0])
		.filter((message) => message?.role === "toolResult" && message.toolName === "set_routine")
		.at(-1);
	assert.ok(stopped?.role === "toolResult");
	assert.doesNotMatch(JSON.stringify(stopped), /"name":"dream"/);
	console.log(
		"dream routine woke the agent; skill curated profile, skills, issues and routine without a hidden conversation",
	);
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
