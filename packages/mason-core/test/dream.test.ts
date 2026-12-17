import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-ai";
import { createAgent, type FauxStep, ToolResultEntry } from "../index.ts";
import { bash } from "./codemode.ts";

const call = (name: string, args: JsonObject): FauxStep => ({ call: name, arguments: args });

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const home = await mkdtemp(join(tmpdir(), "mason-dream-routine-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	await cp(new URL("../../../examples/dream/skills", import.meta.url), join(agentDir, "skills"), {
		recursive: true,
	});
	await mkdir(join(agentDir, "routines"), { recursive: true });
	await cp(
		new URL("../../../examples/dream/routines/dream.sh", import.meta.url),
		join(agentDir, "routines", "dream.sh"),
	);
	await writeFile(join(agentDir, "issues.md"), "- Open: boat trailer tire is flat.\n- Resolved: keel question.\n");
	await writeFile(join(agentDir, "profile.md"), "They sail on weekends.\n");
	return { home, agentDir };
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const save = (path: string, content: string): FauxStep => {
	const directory = path.includes("/") ? `../${path.slice(0, path.lastIndexOf("/"))}` : "../";
	return bash(`mkdir -p ${directory} && printf '%s' ${shellQuote(content)} > ../${path}`);
};

test(
	"a dream routine event wakes the agent to curate profile, skills, issues and routines as a normal root turn",
	{ timeout: 15_000 },
	async (t) => {
		const { home, agentDir } = await fixture(t);
		const steps: FauxStep[] = [
			call("set_routine", { name: "dream", everySeconds: 60 }),
			bash("cat ../skills/dream/SKILL.md"),
			bash("cat ../issues.md ../profile.md"),
			save("profile.md", "They sail on weekends and race dinghies."),
			bash(
				"mkdir -p ../skills/rigging && printf '%s\\n' '---' 'name: rigging' 'description: Rig a dinghy quickly.' '---' 'Check halyard tension.' > ../skills/rigging/SKILL.md",
			),
			save("issues.md", "- Open: replace trailer tire."),
			call("set_routine", { name: "dream", everySeconds: 0 }),
			"",
		];
		const { agent } = await createAgent({ home, routines: true, storage: "memory", faux: steps });
		try {
			assert.equal("dream" in agent, false);
			await agent.submit("Schedule the dream routine.", "followUp");
			await t.waitFor(
				async () => {
					assert.match(await readFile(join(agentDir, "profile.md"), "utf8"), /race dinghies/);
				},
				{ timeout: 5_000 },
			);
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
			assert.match(await readFile(join(agentDir, "routines", "dream.sh"), "utf8"), /"kind":"dream"/);
			const stopped = entries
				.filter(ToolResultEntry.is)
				.map((entry) => entry.model?.[0])
				.filter((message) => message?.role === "toolResult" && message.toolName === "set_routine")
				.at(-1);
			assert.ok(stopped?.role === "toolResult");
			assert.doesNotMatch(JSON.stringify(stopped), /"name":"dream"/);
		} finally {
			await agent.close();
		}
	},
);

test(
	"a failed dream turn retries on the next routine occurrence and a normal submit triggers the same work",
	{ timeout: 20_000 },
	async (t) => {
		const { home, agentDir } = await fixture(t);
		const steps: FauxStep[] = [
			call("set_routine", { name: "dream", everySeconds: 2 }),
			bash("cat ../skills/dream/SKILL.md"),
			bash("cat ../issues.md"),
			save("profile.md", "Retried dream updated the profile."),
			call("set_routine", { name: "dream", everySeconds: 0 }),
			"",
			save("profile.md", "Manual dream updated the profile."),
			"Done.",
		];
		const { agent } = await createAgent({ home, routines: true, storage: "memory", faux: steps });
		try {
			await agent.conversation.configure({ maxTurns: 1 }, context);
			await agent.submit("Schedule the dream routine.", "followUp");
			await t.waitFor(
				async () => {
					const watch = await agent.watch();
					const failure = watch.value.docs["pi.live"]?.runFailure?.reason;
					await watch.stop();
					assert.equal(failure, "turn_limit");
				},
				{ timeout: 5_000 },
			);
			await agent.conversation.waitForIdle(context);
			await agent.conversation.configure({ maxTurns: 8 }, context);
			await t.waitFor(
				async () => {
					assert.match(await readFile(join(agentDir, "profile.md"), "utf8"), /Retried dream/);
				},
				{ timeout: 8_000 },
			);
			await agent.conversation.waitForIdle(context);
			const manual = await agent.submit("Curate memory now.", "followUp");
			assert.equal((await manual.wait(context)).status, "done");
			await t.waitFor(
				async () => {
					assert.match(await readFile(join(agentDir, "profile.md"), "utf8"), /Manual dream/);
				},
				{ timeout: 5_000 },
			);
			const entries = await agent.entries(200);
			assert.ok(
				entries
					.filter((entry) => entry.kind.startsWith("mason."))
					.every((entry) => entry.kind === "mason.service-events"),
			);
			const children = await agent.conversation.commit(
				(tx) => tx.scanConversations({ ownerConversationId: agent.id }, 10),
				context,
			);
			assert.equal(children.items.length, 0);
		} finally {
			await agent.close();
		}
	},
);
