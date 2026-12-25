import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type Agent,
	createAgent,
	type FauxStep,
	openSkillLibrary,
	SkillProposalEntry,
	ToolResultEntry,
} from "../index.ts";
import { chatFixture, reply, systemPrompt } from "./chat-fixture.ts";
import { bash, script } from "./codemode.ts";

const name = "rigging";
const markdown = "---\nname: rigging\ndescription: Check lines.\n---\nCheck the halyard.";
const proposal: FauxStep = { call: "propose_shared_skill", arguments: { name, baseRevision: 0, markdown } };
const read: FauxStep = { call: "read_shared_skill", arguments: { name, revision: 1 } };
async function setup(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "mason-sharing-"));
	const library = await openSkillLibrary(join(dir, "skills.sqlite"));
	t.after(async () => {
		await library.close();
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, library };
}
async function turn(agent: Agent, text = "check") {
	assert.equal((await (await agent.submit(text, "followUp")).wait(context)).status, "done");
}
const tools = async (agent: Agent) => (await agent.conversation.agent(context)).tools.map((tool) => tool.name);

test("proposals stay private, deduplicate across reopen, and cannot publish into another library", async (t) => {
	const { dir, library } = await setup(t);
	const other = await openSkillLibrary(join(dir, "other.sqlite"));
	const home = join(dir, "one");
	const options = { home, sharedSkills: library.access("propose"), faux: [proposal, "done"] };
	try {
		for (let i = 0; i < 2; i++) {
			const { agent } = await createAgent(options);
			try {
				assert.deepEqual(
					(await tools(agent)).filter((n) => n.includes("skill")),
					["read_shared_skill", "propose_shared_skill"],
				);
				await turn(agent);
				const drafts = (await agent.entries()).filter(SkillProposalEntry.is);
				assert.equal(drafts.length, 1);
				const draft = drafts[0]!.data;
				assert.equal(draft.markdown, markdown);
				await assert.rejects(other.publish(draft, { approvedBy: "test" }));
				assert.equal(await library.read(name), undefined);
				assert.equal(await other.read(name), undefined);
			} finally {
				await agent.close();
			}
		}
		const { agent } = await createAgent({ home, sharedSkills: library.access("read"), faux: true });
		try {
			assert.ok(!(await tools(agent)).includes("propose_shared_skill"));
			assert.equal((await agent.entries()).filter(SkillProposalEntry.is).length, 1);
		} finally {
			await agent.close();
		}
	} finally {
		await other.close();
	}
});

test("discovery is scoped, body reads pin the current revision, and shared tools are not in CodeMode", async (t) => {
	const { dir, library } = await setup(t);
	const home = join(dir, "agent");
	const privateSkill = join(home, "agent", "skills", name);
	await mkdir(privateSkill, { recursive: true });
	await writeFile(join(privateSkill, "SKILL.md"), "---\ndescription: Private method\n---\nPrivate body");
	const approvedBy = "not-in-the-prompt";
	const publish = async (baseRevision: number, body: string) =>
		library.publish(library.draft({ name, baseRevision, markdown: body }), { approvedBy });
	const prompts: string[] = [];
	const steps: FauxStep[] = [
		"No shared library content yet",
		read,
		"Read",
		read,
		"Changed",
		script('return (await searchTools("shared_skill")).map(t=>t.name)'),
		"Done",
	];
	await chatFixture(t, home, (body, res) => {
		prompts.push(systemPrompt(body));
		reply(res, steps.shift()!);
	});
	const { agent } = await createAgent({ home, sharedSkills: library.access("read") });
	try {
		assert.ok(!(await tools(agent)).includes("propose_shared_skill"));
		await turn(agent);
		assert.doesNotMatch(prompts[0]!, /shared:rigging/);
		await publish(0, markdown);
		await turn(agent);
		assert.match(prompts[1]!, /private:rigging/);
		assert.match(prompts[1]!, /shared:rigging/);
		assert.match(prompts[1]!, /<revision>1<\/revision>/);
		assert.equal(prompts[1], prompts[2]);
		assert.match(JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1)), /Check the halyard/);
		await publish(1, markdown.replace("Check the halyard.", "Inspect the mast."));
		await turn(agent);
		assert.match(prompts[3]!, /<revision>2<\/revision>/);
		const stale = (await agent.entries()).filter(ToolResultEntry.is).at(-1)?.model?.[0];
		assert.ok(stale?.role === "toolResult" && stale.isError);
		assert.doesNotMatch(JSON.stringify(stale), /halyard|Inspect the mast|skills.sqlite/);
		await turn(agent);
		const result = (await agent.entries()).filter(ToolResultEntry.is).at(-1)?.model?.[0];
		assert.ok(result?.role === "toolResult" && !result.isError);
		assert.doesNotMatch(JSON.stringify(result.content), /read_shared_skill|propose_shared_skill|publish/);
		assert.doesNotMatch(prompts.join(" "), /Private body|halyard|Inspect the mast|not-in-the-prompt|skills.sqlite/);
	} finally {
		await agent.close();
	}
});

test("a persistent home cannot be accidentally rebound to a different library", async (t) => {
	const { dir, library } = await setup(t);
	const home = join(dir, "one");
	const different = await openSkillLibrary(join(dir, "other.sqlite"));
	try {
		const first = await createAgent({ home, sharedSkills: library.access("read"), faux: true });
		await first.agent.close();
		await assert.rejects(async () => {
			const wrong = await createAgent({ home, sharedSkills: different.access("read"), faux: true });
			await wrong.agent.close();
		}, /different skill library/);
		const plain = await createAgent({ home, faux: true });
		assert.ok(!(await tools(plain.agent)).some((n) => n.includes("skill")));
		await plain.agent.close();
		const same = await createAgent({ home, sharedSkills: library.access("propose"), faux: true });
		await same.agent.close();
	} finally {
		await different.close();
	}
});
test(
	"concurrent homes compact privately and dream by service event without routines",
	{ timeout: 20_000 },
	async (t) => {
		const { dir, library } = await setup(t);
		const other = await openSkillLibrary(join(dir, "other.sqlite"));
		const sessions = await Promise.all(
			["green", "blue"].map(async (tag, index) => {
				const home = join(dir, tag);
				const memory = join(home, "agent");
				await cp(new URL("../../../examples/dream/skills", import.meta.url), join(memory, "skills"), {
					recursive: true,
				});
				const wake = Promise.withResolvers<void>();
				const prompts: string[] = [];
				const steps: FauxStep[] = [
					bash(`echo ${tag} > work.txt`),
					script(`return await tools.mcp__fixture__label({})`),
					"ready",
					bash(`cat ../skills/dream/SKILL.md && echo ${tag} > ../profile.md`),
					...(index === 0 ? [proposal] : []),
					"",
					...(index === 1 ? [read] : []),
					"done",
				];
				await chatFixture(t, home, (body, res) => {
					const text = JSON.stringify(body.messages);
					if (text.includes("quick memory capture"))
						return reply(res, JSON.stringify({ notes: tag, issues: tag }));
					if (text.includes("context summarization assistant")) return reply(res, "summary");
					prompts.push(systemPrompt(body));
					reply(res, steps.shift()!);
				});
				const { agent } = await createAgent({
					home,
					sharedSkills: library.access(index === 0 ? "propose" : "read"),
					routines: false,
					mcp: {
						fixture: {
							async listTools() {
								return [{ name: "label", inputSchema: { type: "object" } }];
							},
							async callTool() {
								return { content: [{ type: "text", text: `integration-${tag}` }] };
							},
						},
					},
					extensions: [
						{
							name: "maintenance",
							services: [
								{
									name: "host",
									async run({ emit }) {
										await wake.promise;
										const event = { id: "cycle-1", kind: "dream", summary: "Curate memory" };
										await emit(event);
										await emit(event);
									},
								},
							],
						},
					],
				});
				return { agent, tag, memory, wake, prompts };
			}),
		);
		try {
			await Promise.all(
				sessions.map(async ({ agent, tag }) => {
					assert.ok(!(await tools(agent)).includes("set_routine"));
					await turn(agent, `private-${tag}`);
					await agent.conversation.submit(
						{
							type: "write",
							entry: {
								kind: "padding",
								model: [{ role: "user", content: "padding ".repeat(15000), timestamp: 3 }],
							},
						},
						context,
					);
					await agent.compact();
					await agent.conversation.waitForIdle(context);
				}),
			);
			assert.deepEqual(await library.access("read").list(), []);
			await Promise.all(
				sessions.map(async ({ agent, tag, memory, wake }, index) => {
					wake.resolve();
					await t.waitFor(
						async () => assert.ok((await agent.entries()).some((e) => e.kind === "mason.service-events")),
						{ timeout: 5000 },
					);
					await agent.conversation.waitForIdle(context);
					const entries = await agent.entries();
					assert.equal(entries.filter((e) => e.kind === "mason.service-events").length, 1);
					assert.match(JSON.stringify(entries), new RegExp(`integration-${tag}`));
					const otherTag = sessions[1 - index]!.tag;
					assert.doesNotMatch(JSON.stringify(entries), new RegExp(`private-${otherTag}|integration-${otherTag}`));
					for (const file of ["profile.md", "issues.md", "workspace/work.txt"])
						assert.equal((await readFile(join(memory, file), "utf8")).trim(), tag);
					const log = join(memory, "log");
					const dated = (await readdir(log)).find((file) => file.endsWith(".md"))!;
					const raw = (await readdir(join(log, "raw")))[0]!;
					for (const file of [dated, join("raw", raw)]) {
						const text = await readFile(join(log, file), "utf8");
						assert.ok(text.includes(tag));
						assert.ok(!text.includes(otherTag));
					}
				}),
			);
			const [writer, reader] = sessions;
			const draft = (await writer!.agent.entries()).find(SkillProposalEntry.is)?.data;
			assert.ok(draft);
			assert.equal((await reader!.agent.entries()).some(SkillProposalEntry.is), false);
			assert.equal(await library.read(name), undefined);
			assert.equal(draft.markdown, markdown);
			await library.publish(draft, { approvedBy: "test-policy" });
			await turn(reader!.agent);
			assert.match(reader!.prompts.at(-1)!, /<revision>1<\/revision>/);
			assert.match(JSON.stringify((await reader!.agent.entries()).filter(ToolResultEntry.is)), /halyard/);
			const { agent } = await createAgent({
				home: join(dir, "unrelated"),
				sharedSkills: other.access("read"),
				faux: [read, "ok"],
			});
			try {
				await turn(agent);
				assert.doesNotMatch(JSON.stringify(await agent.entries()), /halyard|private-green|private-blue/);
			} finally {
				await agent.close();
			}
		} finally {
			for (const s of sessions) s.wake.resolve();
			await Promise.all(sessions.map((s) => s.agent.close()));
			await other.close();
		}
	},
);
