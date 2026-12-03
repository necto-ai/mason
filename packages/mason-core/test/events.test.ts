import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Agent, createAgent, type FauxStep, type MasonExtension, SystemEntry, ToolResultEntry } from "../index.ts";

type Request = {
	model: string;
	state: ReturnType<typeof event> & { source: string; at: number };
	questions: { route: { type: string; instructions: string; criteria: Record<string, string> } };
};

const classifier = { provider: "typesafe", model: "jev-latest" };
const prompt = "Wake for appointments; log newsletters.";
const event = (id: string) => ({ id, kind: "calendar", summary: `Summary of ${id}` });
const source = (...ids: string[]): MasonExtension => ({
	name: "calendar",
	services: [
		{
			name: "calendar",
			async run({ emit }) {
				for (const id of ids) await emit(event(id));
			},
		},
	],
});

async function fixture(t: TestContext, classify: (body: Request) => string | undefined | Promise<string | undefined>) {
	const home = await mkdtemp(join(tmpdir(), "mason-events-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const server = createServer(async (req, res) => {
		assert.equal(req.url, "/systemone");
		assert.equal(req.headers.authorization, "Bearer fixture-token");
		let raw = "";
		for await (const chunk of req.setEncoding("utf8")) raw += chunk;
		const body: Request = JSON.parse(raw);
		const choice = await classify(body);
		res.setHeader("content-type", "application/json");
		if (choice === "error") res.statusCode = 400;
		res.end(
			JSON.stringify({
				answers: choice
					? { route: { type: "choice", choice, probabilities: { log: 0.7, wake: 0.3 }, confidence: 0.4 } }
					: {},
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	await mkdir(join(home, "service", "data"), { recursive: true });
	await mkdir(join(home, "agent", "log"), { recursive: true });
	await writeFile(
		join(home, "service", "data", "models.json"),
		JSON.stringify({
			providers: { typesafe: { baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: "fixture-token" } },
		}),
	);
	const file = join(home, "agent", "event-filter.txt");
	await writeFile(file, prompt);
	return { home, file };
}

const logPath = (home: string, at: number) => {
	const day = new Date(at);
	return join(
		home,
		"agent",
		"log",
		`${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}.events.json`,
	);
};
const journal = async (agent: Agent) =>
	(await agent.eventJournal!.entries({ order: "ascending" }, 50, undefined, context)).items;
const inputs = async (agent: Agent) =>
	(await agent.entries(100))
		.flatMap((e) => (e.kind === "mason.service-events" ? (e.data as { id: string }[]) : []))
		.map((e) => e.id);
async function until(check: () => Promise<boolean>, message: string) {
	for (let i = 0; i < 400; i++) {
		if (await check()) return;
		await delay(20);
	}
	assert.fail(message);
}
async function settled(agent: Agent, count: number, wakes: number) {
	await until(
		async () =>
			(await journal(agent)).filter((e) => e.kind === "mason.event-decision").length === count &&
			(await inputs(agent)).length === wakes,
		"events did not settle",
	);
	return journal(agent);
}

test(
	"Pi routes log and wake; missing answers, invalid choices, errors and timeouts fail open",
	{ timeout: 12000 },
	async (t) => {
		const seen: Request[] = [];
		const { home } = await fixture(t, async (body) => {
			seen.push(body);
			if (body.state.id === "timeout") {
				await delay(6000, undefined, { ref: false });
				return "log";
			}
			return body.state.id === "missing" ? undefined : body.state.id;
		});
		const ids = ["log", "wake", "missing", "invalid", "error", "timeout"];
		const open = () => createAgent({ home, faux: true, eventFilter: classifier, extensions: [source(...ids)] });
		let { agent } = await open();
		try {
			const entries = await settled(agent, 6, 5);
			assert.deepEqual(await inputs(agent), ids.slice(1));
			assert.deepEqual(
				entries
					.filter((e) => e.kind === "mason.event-decision")
					.map((e) => (e.data as { verdict: string }).verdict),
				["log", "wake", ...Array(4).fill("bypassed")],
			);
			const logged = seen[0]!.state;
			assert.deepEqual(Object.keys(seen[0]!.questions.route.criteria), ["log", "wake"]);
			assert.match(seen[0]!.questions.route.instructions, /Wake for appointments; log newsletters\./);
			assert.deepEqual(JSON.parse(await readFile(logPath(home, logged.at), "utf8")), [logged]);
		} finally {
			await agent.close();
		}
		({ agent } = await open());
		try {
			await delay(200);
			assert.equal(seen.length, 6);
			assert.deepEqual(await inputs(agent), ids.slice(1));
			assert.deepEqual(JSON.parse(await readFile(logPath(home, seen[0]!.state.at), "utf8")), [seen[0]!.state]);
		} finally {
			await agent.close();
		}
	},
);

test("a failed projection leaves the log decision pending and replay recognizes an already projected receipt", async (t) => {
	const started = Promise.withResolvers<Request["state"]>();
	const respond = Promise.withResolvers<string>();
	const { home } = await fixture(t, async (body) => {
		started.resolve(body.state);
		return respond.promise;
	});
	let stopped = false;
	const calendar = source("log");
	const { agent } = await createAgent({
		home,
		faux: true,
		eventFilter: classifier,
		extensions: [
			{
				...calendar,
				services: [
					{
						name: "calendar",
						async run(args) {
							await calendar.services![0]!.run(args);
							await delay(60_000, undefined, { signal: args.signal }).catch(() => undefined);
							stopped = true;
						},
					},
				],
			},
		],
	});
	let path: string;
	let receipt: Request["state"];
	try {
		receipt = await started.promise;
		path = logPath(home, receipt.at);
		await mkdir(path);
		respond.resolve("log");
		// Wait for the worker to stop on the filesystem error, not shutdown during classification.
		await until(async () => stopped, "projection did not fail");
		assert.equal((await journal(agent)).length, 1);
	} finally {
		await agent.close();
	}
	await rmdir(path);
	// Reproduce the disk state after a successful rename but before the cursor commit.
	await writeFile(path, JSON.stringify([receipt]));
	const { agent: reopened } = await createAgent({ home, faux: true, extensions: [source("log", "unfiltered")] });
	try {
		const entries = await settled(reopened, 2, 1);
		assert.deepEqual(await inputs(reopened), ["unfiltered"]);
		assert.match(JSON.stringify(entries), /"verdict":"bypassed"/);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [receipt]);
	} finally {
		await reopened.close();
	}
});

const call = (name: string, args: Record<string, string>): FauxStep => ({ call: name, arguments: args });
const read = (path: string) => call("memory_read", { path });
const evidence = [...Array.from({ length: 5 }, () => read("profile.md")), "Done collecting evidence"];
async function revise(agent: Agent) {
	const submission = await agent.submit("Gather evidence for revision", "followUp", context);
	assert.equal((await submission.wait(context)).status, "done");
	const id = await agent.revise(context);
	await agent.conversation.waitForIdle(context);
	const [child] = await agent.conversation.commit(
		async (tx) => (await tx.scanConversations({ ownerTaskId: id }, 1)).items,
		context,
	);
	assert.ok(child, "revision ran");
	return (await agent.conversation.commit((tx) => tx.scanEntries({ conversationId: child.id }, 50), context)).items;
}

test(
	"revision tries a candidate in Code Mode and only an explicit save changes live routing",
	{ timeout: 12000 },
	async (t) => {
		const candidate = "Wake for this calendar feed.";
		const seen: Request[] = [];
		const { home, file } = await fixture(t, (request) => {
			seen.push(request);
			return request.questions.route.instructions.endsWith(candidate) ? "wake" : "log";
		});
		const advance = Promise.withResolvers<void>();
		const code = `const list = await tools.memory_list({ path: "log" });
const file = list.match(/\\d{4}-\\d{2}-\\d{2}\\.events\\.json/)[0];
const [event] = JSON.parse(await tools.memory_read({ path: "log/" + file }));
return { verdict: await testEventFilter({ prompt: ${JSON.stringify(candidate)}, event }), modelsAvailable: typeof models !== "undefined" };`;
		const { agent } = await createAgent({
			home,
			eventFilter: classifier,
			tools: { maxDeclared: 12 },
			faux: [
				...evidence,
				call("codemode", { code }),
				"Candidate tried but not saved",
				...evidence,
				read("event-filter.txt"),
				call("memory_write", { path: "event-filter.txt", content: candidate }),
				"Saved",
				"Woken",
			],
			extensions: [
				{
					name: "calendar",
					services: [
						{
							name: "calendar",
							async run({ emit }) {
								await emit(event("first"));
								await advance.promise;
								await emit(event("second"));
							},
						},
					],
				},
			],
		});
		try {
			const journalBefore = await settled(agent, 1, 0);
			const first = seen[0]!;
			const path = logPath(home, first.state.at);
			const child = await revise(agent);
			assert.match(JSON.stringify(child.filter(SystemEntry.is)), /temporary examples.*replay likely mistakes/);
			const result = child.filter(ToolResultEntry.is)[0]?.model?.[0];
			assert.ok(result?.role === "toolResult" && !result.isError);
			const output = result.content.at(-1);
			assert.ok(output?.type === "text");
			assert.deepEqual(JSON.parse(output.text), { verdict: "wake", modelsAvailable: false });
			assert.equal(seen.length, 2);
			const trial = seen[1]!;
			assert.equal(
				trial.questions.route.instructions,
				first.questions.route.instructions.replace(prompt, candidate),
			);
			assert.deepEqual(
				{
					...trial,
					questions: { route: { ...trial.questions.route, instructions: first.questions.route.instructions } },
				},
				first,
			);
			assert.equal(await readFile(file, "utf8"), prompt);
			assert.deepEqual(await journal(agent), journalBefore);
			assert.deepEqual(await inputs(agent), []);
			assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [first.state]);

			const edited = await revise(agent);
			assert.match(JSON.stringify(edited.filter(ToolResultEntry.is)), /wrote event-filter.txt/);
			assert.equal(await readFile(file, "utf8"), candidate);
			advance.resolve();
			await settled(agent, 2, 1);
			assert.equal(seen[2]!.questions.route.instructions, trial.questions.route.instructions);
			assert.deepEqual(await inputs(agent), ["second"]);
			assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [first.state]);
		} finally {
			advance.resolve();
			await agent.close();
		}
	},
);

test("inactive revision has no filter instructions, Code Mode, or access to old filter files", async (t) => {
	const { home, file } = await fixture(t, () => assert.fail("inactive filter called the classifier"));
	const dayPath = logPath(home, Date.now());
	await writeFile(dayPath, '[{"summary":"private log record"}]');
	const { agent } = await createAgent({
		home,
		tools: { maxDeclared: 12 },
		faux: [
			...evidence,
			read("event-filter.txt"),
			read(dayPath),
			call("memory_grep", { pattern: "private log record" }),
			call("memory_write", { path: "event-filter.txt", content: "changed" }),
			call("codemode", { code: "return 'unexpected'" }),
			"Done",
		],
	});
	try {
		const child = await revise(agent);
		assert.doesNotMatch(JSON.stringify(child.filter(SystemEntry.is)), /event-filter|testEventFilter/);
		const results = child.filter(ToolResultEntry.is);
		assert.equal(results.length, 5);
		assert.doesNotMatch(JSON.stringify(results), /Wake for appointments|private log record|unexpected/);
		const codemode = results.find((e) => e.model?.[0]?.role === "toolResult" && e.model[0].toolName === "codemode");
		assert.ok(codemode?.data?.diagnostics.some((d) => d.code === "tool_unavailable"));
		assert.equal(await readFile(file, "utf8"), prompt);
	} finally {
		await agent.close();
	}
});

test("invalid classifier or prompt is rejected at startup", async (t) => {
	const { home, file } = await fixture(t, () => assert.fail("startup made a classifier request"));
	await assert.rejects(
		createAgent({ home, faux: true, eventFilter: { provider: "", model: "jev-latest" } }),
		/requires a classifier provider and model ID/,
	);
	await assert.rejects(
		createAgent({ home, faux: true, eventFilter: { provider: "ollama", model: "bonsai-2:9b" } }),
		/Unknown text classifier/,
	);
	await writeFile(file, " \n");
	await assert.rejects(createAgent({ home, faux: true, eventFilter: classifier }), /must contain non-blank rules/);
});
