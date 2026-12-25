import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAgent, openSkillLibrary, SkillProposalEntry, ToolResultEntry } from "../../packages/mason-core/index.ts";

const dir = await mkdtemp(join(tmpdir(), "mason-shared-skills-"));
const library = await openSkillLibrary(join(dir, "skills.sqlite"));
const name = "rigging";
const markdown = `---
name: rigging
description: Prepare a dinghy before sailing.
---
Check halyard tension before leaving the dock.`;

const { agent: writer } = await createAgent({
	home: join(dir, "a"),
	sharedSkills: library.access("propose"),
	faux: [{ call: "propose_shared_skill", arguments: { name, baseRevision: 0, markdown } }, "Drafted."],
});
const { agent: reader } = await createAgent({
	home: join(dir, "b"),
	sharedSkills: library.access("read"),
	faux: [{ call: "read_shared_skill", arguments: { name, revision: 1 } }, "Checked."],
});
try {
	await (await writer.submit("Suggest a procedure for the team.", "followUp")).wait(context);
	const proposal = (await writer.entries()).find(SkillProposalEntry.is)?.data;
	assert.ok(proposal);
	assert.equal(await library.read(name), undefined);

	// Only the host approves. This offline example allows exactly one known document.
	assert.equal(proposal.markdown, markdown);
	const published = await library.publish(proposal, { approvedBy: "demo-policy" });
	await (await reader.submit("Check the rigging procedure.", "followUp")).wait(context);
	const entries = await reader.entries();
	assert.equal(entries.some(SkillProposalEntry.is), false);
	assert.match(JSON.stringify(entries.filter(ToolResultEntry.is)), /Check halyard tension/);
	console.log(`Private proposal → reviewed ${name} v${published.revision} → read from an independent home`);
} finally {
	await Promise.all([writer.close(), reader.close()]);
	await library.close();
	await rm(dir, { recursive: true, force: true });
}
