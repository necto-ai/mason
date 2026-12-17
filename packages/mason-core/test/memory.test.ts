import assert from "node:assert/strict";
import { test } from "node:test";
import { render, today } from "../src/prompt/memory.ts";

test("the prompt budget counts only agent-visible skills, newest first, with no dangling entries", () => {
	const skills: [string, string, number][] = Array.from({ length: 35 }, (_, i) => [
		`s${i}`,
		"---\ndescription: Tie lines.\n---\nPRIVATE",
		i,
	]);
	skills.push(["manual", "---\ndescription: Manual\ndisable-model-invocation: true\n---", 36]);
	const first = render({ skills }, "agent");
	assert.equal(first, render({ skills }, "agent"));
	assert.equal(first.match(/<skill>/g)?.length, 30);
	assert.match(first, /<name>s34<\/name>/);
	assert.doesNotMatch(first, /manual|PRIVATE|<name>s4<\/name>/);
	const full = render(
		{
			profile: "o".repeat(5000),
			skills: skills.map(([name, , i]) => [name, `---\ndescription: "${"&".repeat(1024)}"\n---`, i]),
		},
		"agent",
	);
	assert.ok(full.length <= 10000);
	assert.match(full, /<\/memory>$/);
	assert.equal(today(new Date(2026, 0, 1, 0, 1)), "2026-01-01");
});
