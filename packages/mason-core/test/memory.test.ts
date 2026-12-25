import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceMemory, render, today } from "../src/prompt/memory.ts";

test("the prompt budget counts only agent-visible skills, newest first, with no dangling entries", () => {
	const skills: [string, string, number][] = Array.from({ length: 35 }, (_, i) => [
		`s${i}`,
		"---\ndescription: Tie lines.\n---\nPRIVATE",
		i,
	]);
	skills.push(["manual", "---\ndescription: Manual\ndisable-model-invocation: true\n---", 36]);
	const first = render({ skills }, "agent");
	assert.equal(first, render({ skills }, "agent"));
	assert.match(first, /A routine event with kind "dream"/);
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

const fakeEnv = (output: string) =>
	({
		exec: async (
			_command: unknown,
			options: { onOutput?: (text: string, context: unknown, info: { stream: "stdout" }) => void } | undefined,
		) => {
			options?.onOutput?.(output, undefined, { stream: "stdout" });
			return { ok: true, value: { exitCode: 0 } };
		},
	}) as never;

test("shared skills render beside private ones with collision labels, revisions and no paths", () => {
	const privateSkills: [string, string, number][] = [
		["sail", "---\nname: sail\ndescription: Tie sails & knot ropes.\n---\nBODY PRIVATE SAIL", 2],
		["anchor", "---\nname: anchor\ndescription: Drop anchor.\n---\nBODY PRIVATE ANCHOR", 1],
	];
	const shared = [
		{ name: "sail", description: "Shared <sail> briefing & check.", revision: 3 },
		{ name: "galley", description: "Cook in the galley.", revision: 1 },
	];
	const text = render({ profile: "Profile", skills: privateSkills }, "..", shared);
	assert.match(text, /<name>private:sail<\/name>/);
	assert.match(text, /<name>shared:sail<\/name>/);
	assert.match(text, /<name>private:anchor<\/name>/);
	assert.match(text, /<name>shared:galley<\/name>/);
	assert.match(text, /<description>Tie sails &amp; knot ropes\.<\/description>/);
	assert.match(text, /<description>Shared &lt;sail&gt; briefing &amp; check\.<\/description>/);
	assert.match(text, /<revision>3<\/revision>/);
	assert.match(text, /<revision>1<\/revision>/);
	assert.match(text, /read_shared_skill\(\{name,revision\}\)/);
	assert.match(text, /bare name/);
	assert.doesNotMatch(text, /BODY PRIVATE|SKILL BODY|PRIVATE SAIL/);
	assert.match(
		text,
		/<name>private:anchor<\/name><description>Drop anchor\.<\/description><location>\.\.\/skills\/anchor\/SKILL\.md<\/location>/,
	);
	const sharedPointer = text.match(/<skill><name>shared:sail<\/name>.*?<\/skill>/)?.[0] ?? "";
	assert.ok(sharedPointer);
	assert.doesNotMatch(sharedPointer, /<location>|libraryId|test-library/);
	assert.match(sharedPointer, /<revision>3<\/revision>/);
	const empty = render({ profile: "Profile", skills: privateSkills }, "..", []);
	assert.match(empty, /A service event with kind "dream"/);
	assert.doesNotMatch(empty, /read_shared_skill|private:/);
});

test("combined private and shared pointers are fair and stay inside the memory budget", () => {
	const privateSkills: [string, string, number][] = Array.from({ length: 35 }, (_, i) => [
		`p${i}`,
		`---\nname: p${i}\ndescription: Private ${i}\n---\n`,
		i,
	]);
	const shared = Array.from({ length: 35 }, (_, i) => ({
		name: `s${String(i).padStart(2, "0")}`,
		description: `Shared ${i}`,
		revision: i + 1,
	}));
	const text = render({ skills: privateSkills }, "agent", shared);
	assert.equal(text.match(/<skill>/g)?.length, 30);
	assert.equal(text.match(/<location>/g)?.length, 15);
	assert.equal(text.match(/<revision>/g)?.length, 15);
	assert.match(text, /<name>private:p34<\/name>/);
	assert.match(text, /<name>private:p20<\/name>/);
	assert.doesNotMatch(text, /<name>private:p19<\/name>/);
	assert.match(text, /<name>shared:s00<\/name>/);
	assert.match(text, /<name>shared:s14<\/name>/);
	assert.doesNotMatch(text, /<name>shared:s15<\/name>/);
	const longDescription = "x".repeat(1024);
	const full = render(
		{
			profile: "o".repeat(5000),
			issues: "i".repeat(4000),
			skills: privateSkills.map(([name, _, i]) => [name, `---\ndescription: "${longDescription}"\n---`, i]),
		},
		"agent",
		[{ name: "sail", description: longDescription, revision: 1 }],
	);
	assert.ok(full.length <= 10000);
	assert.match(full, /<\/memory>$/);
	assert.ok((full.match(/<skill>/g)?.length ?? 0) <= 30);
});

test("invalid shared headers are omitted", () => {
	const text = render({}, "..", [
		{ name: "Bad Name", description: "x", revision: 1 },
		{ name: "newline", description: "line\nbreak", revision: 1 },
		{ name: "blank", description: " ", revision: 1 },
		{ name: "zero", description: "Good", revision: 0 },
		{ name: "good", description: "Good", revision: 1 },
	]);
	assert.match(text, /<name>shared:good<\/name>/);
	assert.doesNotMatch(text, /Bad Name|newline|blank|zero/);
});

test("missing private memory on SSH still discovers shared skills, and catalog failures keep private memory", async () => {
	const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
	const shared = {
		libraryId: "test-library",
		list: async () => [{ name: "sail", description: "Shared sail", revision: 2 }],
		read: async () => {
			throw new Error("stale");
		},
	};
	const sshMemory = await deviceMemory(fakeEnv("null"), "agent", shared).prompt(BACKGROUND_CONTEXT);
	assert.ok(sshMemory);
	assert.match(sshMemory, /<name>shared:sail<\/name>/);
	assert.match(sshMemory, /<revision>2<\/revision>/);
	assert.match(sshMemory, /read_shared_skill\(\{name,revision\}\)/);
	assert.doesNotMatch(sshMemory, /<location>/);

	let calls = 0;
	const failing = {
		libraryId: "test-library",
		list: async () => {
			calls++;
			throw new Error("catalog down");
		},
		read: async () => "",
	};
	const privateOutput = JSON.stringify({
		profile: "Owner prefers blue.",
		issues: null,
		skills: [["sail", "---\nname: sail\ndescription: Tie sails.\n---", 1]],
	});
	const privateMemory = await deviceMemory(fakeEnv(privateOutput), "..", failing).prompt(BACKGROUND_CONTEXT);
	assert.equal(calls, 1);
	assert.ok(privateMemory);
	assert.match(privateMemory, /Owner prefers blue\./);
	assert.match(privateMemory, /<name>sail<\/name>/);
	assert.match(privateMemory, /<location>\.\.\/skills\/sail\/SKILL\.md<\/location>/);
	assert.doesNotMatch(privateMemory, /read_shared_skill|shared:/);
});
