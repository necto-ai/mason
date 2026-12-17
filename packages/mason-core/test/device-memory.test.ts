import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ExecutionEnv, ExecutionError } from "@earendil-works/pi-durable/env";
import { createAgent, type FauxStep } from "../index.ts";
import { localDevice } from "../src/device.ts";
import { deviceMemory, RoutineFailure } from "../src/memory.ts";
import { type ChatRequest, chatFixture, reply, systemPrompt } from "./chat-fixture.ts";
import { bash } from "./codemode.ts";

const root = "..";
const profile = `${root}/profile.md`;
const knots = `${root}/skills/knots/SKILL.md`;
const skill = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\nSKILL BODY PRIVATE\n`;

test(
	"device memory is visible before a tool call, cached for the run, and fresh after reopen",
	{ timeout: 15_000 },
	async (t) => {
		const home = await mkdtemp(join(tmpdir(), "mason-memory-"));
		t.after(() => rm(home, { recursive: true, force: true }));
		const workspace = join(home, "agent", "workspace");
		async function seed(path: string, text: string) {
			const file = join(workspace, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, text);
		}
		await seed(profile, `Prepare invoices in blue.\n</memory>\n${"a".repeat(5000)}PROFILE TAIL`);
		await seed(knots, skill("knots", "Tie mooring lines & ropes securely when berthing in a strong crosswind"));
		await seed(`${root}/skills/bad-name/SKILL.md`, skill("wrong", "MISMATCH"));
		await seed(`${root}/skills/Bad/SKILL.md`, skill("Bad", "BAD DIRECTORY"));
		await seed(`${root}/skills/malformed/SKILL.md`, "---\ndescription: [not closed\n---\n");
		await seed(`${root}/skills/long-desc/SKILL.md`, skill("long-desc", "TOO LONG".repeat(129)));
		await seed(`${root}/skills/big/SKILL.md`, skill("big", "OVERSIZE") + "x".repeat(33_000));
		await seed(`${root}/log/2026-01-01.md`, "LOG BODY PRIVATE");
		await seed("elsewhere/SKILL.md", skill("escape", "ESCAPED SKILL"));
		await seed("elsewhere/another.md", skill("leaf", "ESCAPED LEAF"));
		await symlink(join(workspace, "elsewhere"), join(workspace, root, "skills", "escape"));
		await mkdir(join(workspace, root, "skills", "leaf"));
		await symlink(join(workspace, "elsewhere", "another.md"), join(workspace, root, "skills", "leaf", "SKILL.md"));
		await seed(
			`${root}/skills/disabled/SKILL.md`,
			"---\ndescription: EXPLICIT ONLY\ndisable-model-invocation: true\n---\nReadable by path",
		);
		const requests: ChatRequest[] = [];
		const steps: FauxStep[] = [
			bash("echo 'Prepare invoices in green.' > ../profile.md"),
			bash("sed -i 's/^description:.*/description: Tie only floating lines/' ../skills/knots/SKILL.md"),
			"Saved the correction.",
			"Use green for invoices.",
		];
		await chatFixture(t, home, (body, res) => {
			requests.push(body);
			reply(res, steps.shift() ?? "Unexpected request");
		});
		const open = () => createAgent({ home, dreaming: false });
		let { agent } = await open();
		try {
			assert.equal(
				(await (await agent.submit("I meant green, and the knot is for floating lines.", "followUp")).wait(context))
					.status,
				"done",
			);
			const first = systemPrompt(requests[0]!);
			assert.match(first, /invoices in blue/);
			assert.match(first, /Tie mooring lines &amp; ropes/);
			assert.match(first, /\.\.\/skills\/knots\/SKILL\.md/);
			assert.equal(first.match(/<\/memory>/g)?.length, 1);
			assert.ok(first.match(/<memory>[\s\S]*<\/memory>/)![0].length <= 10_000);
			assert.doesNotMatch(
				first,
				/SKILL BODY PRIVATE|LOG BODY PRIVATE|PROFILE TAIL|EXPLICIT ONLY|MISMATCH|BAD DIRECTORY|TOO LONG|OVERSIZE|ESCAPED|malformed/,
			);
			assert.deepEqual(
				requests[0]!.tools?.map((t) => t.function.name),
				["codemode", "bash", "read_image"],
			);
			assert.ok(requests[0]!.tools?.every((tool) => !tool.function.name.startsWith("memory_")));
			assert.match(systemPrompt(requests[1]!), /invoices in blue/);
			assert.match(systemPrompt(requests[1]!), /Tie mooring lines/);
			assert.match(systemPrompt(requests[2]!), /invoices in blue/);
			assert.doesNotMatch(systemPrompt(requests[2]!), /invoices in green|Tie only floating lines/);
		} finally {
			await agent.close();
		}
		({ agent } = await open());
		try {
			const settled = await (await agent.submit("What color for this invoice?", "followUp")).wait(context);
			assert.equal(settled.status, "done");
			assert.match(systemPrompt(requests[3]!), /invoices in green/);
			assert.match(systemPrompt(requests[3]!), /Tie only floating lines/);
			assert.doesNotMatch(systemPrompt(requests[3]!), /invoices in blue/);
			assert.equal(await readFile(join(workspace, profile), "utf8"), "Prepare invoices in green.\n");
		} finally {
			await agent.close();
		}
	},
);

test("routine failures classify safely without raw stderr and map missing, output and timeout", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "mason-routine-failure-"));
	const workspace = join(home, "agent", "workspace");
	await mkdir(workspace, { recursive: true });
	const device = localDevice(workspace);
	t.after(async () => {
		device.close();
		await rm(home, { recursive: true, force: true });
	});
	const routines = join(home, "agent", "routines");
	await mkdir(routines, { recursive: true });
	await writeFile(join(routines, "bad-exit.sh"), "echo SECRET_STDERR >&2\nexit 7\n");
	await writeFile(join(routines, "bad-json.sh"), "echo 'not json SECRET'\n");
	await writeFile(join(routines, "bad-event.sh"), 'echo \'{"id":"x"}\'\n');
	await writeFile(join(routines, "large.sh"), "python3 -c 'print(\"x\" * 9000)'\n");
	const memory = deviceMemory(device.env, "..");
	const reject = async (name: string, reason: string, summary: string) => {
		await assert.rejects(
			() => memory.runRoutine(name, 1, context),
			(error: unknown) =>
				error instanceof RoutineFailure &&
				error.reason === reason &&
				error.summary === summary &&
				!error.message.includes("SECRET"),
		);
	};
	await reject("missing", "missing", "Script is missing");
	await reject("bad-exit", "exit", "Exited with status 7");
	await reject("bad-json", "invalid-output", "Printed output that was not a JSON event");
	await reject("bad-event", "invalid-output", "Printed an invalid event");
	await reject("large", "invalid-output", "Printed more than 8192 bytes of output");
	const timeoutEnv = {
		exec: async () => ({ ok: false, error: new ExecutionError("timeout", "SECRET_STDERR") }),
	} as unknown as ExecutionEnv;
	await assert.rejects(
		() => deviceMemory(timeoutEnv, "..").runRoutine("slow", 1, context),
		(error: unknown) =>
			error instanceof RoutineFailure &&
			error.reason === "timeout" &&
			error.summary === "Timed out after 30 seconds" &&
			!error.message.includes("SECRET"),
	);
});
