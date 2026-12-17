import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgent, loadHomeConfig, ToolResultEntry } from "../index.ts";
import { script } from "./codemode.ts";

async function fixture(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "mason-ext-"));
	const dir = join(home, "service", "extensions");
	const load = () => loadHomeConfig(home, { extensions: true });
	t.after(() => rm(home, { recursive: true, force: true }));
	return { home, dir, load };
}

test("home extensions are opt-in and a file-backed tool runs through createAgent", async (t) => {
	const { home, dir, load } = await fixture(t);
	assert.equal((await loadHomeConfig(home)).extensions, undefined);
	assert.equal((await load()).extensions?.length, 0);
	assert.deepEqual(await readdir(dir), []);
	await writeFile(
		join(dir, "greet #1.mts"),
		`export default {
			name: "greeting",
			tools: [{name: "greet", description: "Greet Mason", parameters: {type: "object"},
				async execute() { return {output: [{type: "text", text: "Hello from a home extension!"}]} }}]
		};`,
	);
	assert.equal((await loadHomeConfig(home)).extensions, undefined);
	const { agent } = await createAgent({
		...(await load()),
		faux: [
			script(
				`const found = await searchTools("greet");\n` +
					`if (!found.some((tool) => tool.name === "greet")) throw new Error("greet was not discoverable");\n` +
					`return await tools.greet({});`,
			),
			"Done",
		],
		storage: "memory",
	});
	try {
		const submission = await agent.submit("Greet Mason.", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		assert.match(
			JSON.stringify((await agent.entries()).filter(ToolResultEntry.is).at(-1)),
			/Hello from a home extension!/,
		);
	} finally {
		await agent.close();
	}
});

test("regular top-level modules load in filename order and can run a service source", async (t) => {
	const { dir, load } = await fixture(t);
	await load();
	await writeFile(join(dir, "z.mjs"), 'export default { name: "last" };');
	await writeFile(
		join(dir, "a.mts"),
		`
		export default { name: "first", services: [{ name: "feed", async run({ emit }) {
			await emit({ id: "1", kind: "updated", summary: "From a home extension" });
		}}] };`,
	);
	await mkdir(join(dir, "sub.mjs"));
	await writeFile(join(dir, "sub.mjs", "broken.mjs"), 'throw new Error("must not load");');
	await writeFile(join(dir, "README.md"), "not an extension");
	await symlink("sub.mjs/broken.mjs", join(dir, "link.mjs"));
	const config = await load();
	assert.deepEqual(
		config.extensions?.map(({ name }) => name),
		["first", "last"],
	);
	const { agent } = await createAgent({ ...config, faux: true, storage: "memory" });
	try {
		assert.ok(agent.eventJournal);
		await t.waitFor(async () => {
			const { items } = await agent.eventJournal!.entries({ order: "ascending" }, 10, undefined, BACKGROUND_CONTEXT);
			assert.match(JSON.stringify(items), /From a home extension/);
		});
	} finally {
		await agent.close();
	}
});

test("bad modules fail with their path; inline startup never imports them", async (t) => {
	const { home, dir, load } = await fixture(t);
	await load();
	const file = join(dir, "broken.mjs");
	await writeFile(file, 'throw new Error("could not import");');
	const { agent } = await createAgent({ home, faux: true, storage: "memory" });
	await agent.close();
	await assert.rejects(load, /broken\.mjs: could not import/);
	await rm(file);
	await writeFile(join(dir, "no-export.mjs"), "export const name = 'not-a-default';");
	await assert.rejects(load, /no-export\.mjs: Expected a MasonExtension default export/);
	await rm(join(dir, "no-export.mjs"));
	await writeFile(join(dir, "bad-source.mjs"), 'export default { name: "bad", services: [{ name: "feed" }] };');
	await assert.rejects(load, /bad-source\.mjs: Expected each service/);
});

test("duplicate extension names identify the disk file and never replace built-ins", async (t) => {
	const { dir, load } = await fixture(t);
	await load();
	await writeFile(join(dir, "a.mjs"), 'export default { name: "device" };');
	const config = await load();
	const open = () => createAgent({ ...config, faux: true, storage: "memory" });
	await assert.rejects(open, /a\.mjs: Duplicate extension "device"/);
	await writeFile(join(dir, "b.mjs"), 'export default { name: "device" };');
	await assert.rejects(load, /b\.mjs: Duplicate extension "device" \(also in .*a\.mjs\)/);
});
