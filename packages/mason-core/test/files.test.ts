import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { createAgent, type EntryRecord, type FileTransferError } from "../index.ts";

const context = () => ({ ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(20_000) });
const bytes = Uint8Array.of(255, 0, 42);
const file = (name: string, content = bytes) => ({ name, bytes: content });
const missing = "aabbccdd-1234-4123-8123-123456789abc";
const marker = (id: string) => `[file:${id}]`;
const error = (code: FileTransferError["code"]) => ({ name: "FileTransferError", code });

function text(entry: EntryRecord | undefined) {
	const message = entry?.model?.[0];
	if (message?.role === "assistant")
		return message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
	return message?.role === "user" ? message.content : undefined;
}
function outboundId(answer: string) {
	const id = /\[file:([0-9a-f-]{36})\]/.exec(answer)?.[1];
	assert.ok(id, answer);
	return id;
}
async function fixture(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "mason-files-test-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	return { home, workspace: join(home, "agent", "workspace"), dbPath: join(home, "service", "data", "files.sqlite") };
}

test("stored metadata, integrity, expiry and limit errors; rejected inputs are not admitted", async (t) => {
	const { home, dbPath } = await fixture(t);
	await assert.rejects(createAgent({ home, faux: true, files: { retentionDays: 0 } }), /retentionDays/);
	const { agent } = await createAgent({
		home,
		faux: true,
		files: { maxFileBytes: 4, maxMessageBytes: 4, maxMessageFiles: 2 },
	});
	try {
		const content = Uint8Array.of(0, 42, 255);
		const upload = await agent.files.put({ ...file("A / B.bin", content), mediaType: "application/x-test" });
		content[0] = 1;
		assert.deepEqual(upload, { id: upload.id, name: "A / B.bin", mediaType: "application/x-test", size: 3 });
		assert.deepEqual(await agent.files.get(upload.id), { ...upload, bytes: Uint8Array.of(0, 42, 255) });
		const other = await agent.files.put(file("other"));
		const empty = await agent.files.put(file("empty", new Uint8Array()));
		await assert.rejects(agent.files.put(file("big", new Uint8Array(5))), error("limit"));
		await assert.rejects(agent.submit(marker(missing), "followUp"), error("missing"));
		await assert.rejects(agent.submit(`${marker(upload.id)}${marker(other.id)}`, "followUp"), error("limit"));
		await assert.rejects(
			agent.submit(`${marker(upload.id)}${marker(other.id)}${marker(empty.id)}`, "followUp"),
			/Too many/,
		);
		const db = new DatabaseSync(dbPath);
		try {
			db.prepare("UPDATE files SET bytes = ? WHERE id = ?").run(bytes, upload.id);
			db.prepare("UPDATE files SET expires = 0 WHERE id = ?").run(other.id);
			await assert.rejects(agent.files.get(upload.id), error("corrupt"));
			await assert.rejects(agent.submit(marker(upload.id), "steer"), error("corrupt"));
			await assert.rejects(agent.files.get(other.id), error("expired"));
			await assert.rejects(agent.submit(marker(other.id), "followUp"), error("expired"));
		} finally {
			db.close();
		}
		assert.deepEqual(await agent.entries(), []);
	} finally {
		await agent.close();
	}
	const { agent: reopened } = await createAgent({ home, faux: true });
	try {
		const db = new DatabaseSync(dbPath);
		try {
			assert.equal(db.prepare("SELECT bytes FROM files WHERE name = 'other'").get()?.bytes, null);
		} finally {
			db.close();
		}
	} finally {
		await reopened.close();
	}
});

test("linked IDs persist without bytes and are opened by the authorized consumer", async (t) => {
	const { home, dbPath, workspace } = await fixture(t);
	const { home: otherHome } = await fixture(t);
	const source = "fake:object/42";
	let available = true;
	let version = "external content, first version";
	let opens = 0;
	const provider = (authorized: boolean) => async (key: string) => {
		opens++;
		assert.equal(key, source);
		if (!authorized || !available) throw new Error("private provider diagnostic with a link token");
		return version;
	};
	const first = (await createAgent({ home, faux: true })).agent;
	const link = await first.files.link({ name: "external.txt", mediaType: "text/plain", size: 2 ** 32, source });
	const upload = await first.files.put(file("snapshot"));
	await first.close();
	let modelInput: unknown;
	const inspect = defineExtension({
		name: "inspect-linked-request",
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					modelInput = messages.at(-1)?.content;
					return undefined;
				},
			}),
		],
	});
	const agent = (await createAgent({ home, faux: [marker(link.id)], extensions: [inspect] })).agent;
	try {
		assert.match(link.id, /^[\da-f-]{36}$/);
		assert.equal((await (await agent.submit(marker(link.id), "followUp")).wait(context())).status, "done");
		assert.equal(text((await agent.entries()).at(-1)), marker(link.id));
		assert.ok(!JSON.stringify(await agent.entries()).includes(source));
		assert.equal(modelInput, marker(link.id));
		assert.ok(!(await readdir(workspace)).includes("inbox"));
		const resolved = await agent.files.resolve(link.id);
		assert.equal(resolved.kind, "link");
		assert.deepEqual(JSON.parse(JSON.stringify(resolved)), { ...link, kind: "link" });
		assert.equal(opens, 0);
		assert.equal(await resolved.open(provider(true)), version);
		version = "external content, second version";
		assert.equal(await resolved.open(provider(true)), version);
		const unavailable = { ...error("unavailable"), message: "Linked file can't be opened" };
		await assert.rejects(resolved.open(provider(false)), unavailable);
		available = false;
		await assert.rejects(resolved.open(provider(true)), unavailable);
		assert.doesNotMatch(JSON.stringify(await agent.entries()), /link token|private provider diagnostic/);
		await assert.rejects(agent.files.get(link.id), error("linked"));
		assert.deepEqual(await agent.files.resolve(upload.id), { ...upload, kind: "snapshot" });
		assert.deepEqual((await agent.files.get(upload.id)).bytes, bytes);
		const db = new DatabaseSync(dbPath);
		try {
			assert.deepEqual(
				db
					.prepare("SELECT id FROM files")
					.all()
					.map((row) => row.id),
				[upload.id],
			);
		} finally {
			db.close();
		}
		assert.ok(!(await readFile(dbPath)).includes("external content"));
	} finally {
		await agent.close();
	}
	const other = (await createAgent({ home: otherHome, faux: true })).agent;
	try {
		await assert.rejects(other.files.resolve(link.id), error("missing"));
		await assert.rejects(other.submit(marker(link.id), "followUp"), error("missing"));
	} finally {
		await other.close();
	}
});

test("defaults allow 25 MiB, 10 distinct refs and 100 MiB per message, with 90-day retention", async (t) => {
	const { home, dbPath } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const max = 25 * 1024 * 1024;
		const start = Date.now();
		const first = await agent.files.put(file("max", new Uint8Array(max)));
		await assert.rejects(agent.files.put(file("too big", new Uint8Array(max + 1))), error("limit"));
		const db = new DatabaseSync(dbPath);
		try {
			const expires = Number(db.prepare("SELECT expires FROM files WHERE id = ?").get(first.id)?.expires);
			assert.ok(expires >= start + 90 * 86_400_000 && expires <= Date.now() + 90 * 86_400_000);
			const add = db.prepare(
				"INSERT INTO files SELECT ?, name, mediaType, ?, expires, digest, zeroblob(?) FROM files WHERE id = ?",
			);
			const ids = [first.id];
			for (let i = 1; i <= 10; i++) {
				const { id } =
					i < 5 ? { id: `${missing.slice(0, -2)}0${i}` } : await agent.files.put(file("empty", new Uint8Array()));
				if (i < 5) add.run(id, max, max, first.id);
				ids.push(id);
			}
			await assert.rejects(agent.submit(ids.slice(0, 5).map(marker).join(" "), "followUp"), /message byte limit/);
			await assert.rejects(agent.submit(ids.map(marker).join(" "), "followUp"), /Too many/);
		} finally {
			db.close();
		}
	} finally {
		await agent.close();
	}
});

test("inbound markers stage once per ref, skip code, retain raw input and isolate staging failures", async (t) => {
	const { home, workspace } = await fixture(t);
	let modelInput: unknown;
	const inspect = defineExtension({
		name: "inspect-input",
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					const message = messages.at(-1);
					if (message?.role === "user") modelInput = message.content;
					return undefined;
				},
			}),
		],
	});
	const { agent } = await createAgent({ home, faux: true, files: { maxMessageFiles: 2 }, extensions: [inspect] });
	try {
		const [good, bad] = await Promise.all([agent.files.put(file("../a b.bin")), agent.files.put(file("file.bin"))]);
		const staged = join(workspace, "inbox", good.id, "a_b.bin");
		const ignored = `\`${marker(missing)}\`\n~~~\n${marker(missing)}\n~~~\n\\${marker(missing)} ${marker(missing)}(https://example.test)`;
		const raw = `${marker(good.id)} ${marker(good.id)} ${marker(bad.id)}\n${ignored}`;
		const first = await agent.submit(raw, "followUp");
		assert.equal((await first.wait(context())).status, "done");
		const badDir = join(workspace, "inbox", bad.id);
		await rename(badDir, `${badDir}-saved`);
		await symlink(`${badDir}-saved`, badDir, "dir");
		await writeFile(staged, Uint8Array.of(7));
		const next = await agent.submit(raw, "followUp");
		assert.equal((await next.wait(context())).status, "done");
		assert.equal(modelInput, `${staged} ${staged} [file unavailable]\n${ignored}`);
		assert.deepEqual(new Uint8Array(await readFile(staged)), bytes);
		assert.equal(text((await agent.entries())[0]), raw);
	} finally {
		await agent.close();
	}
});

test("only final prose exports; refused targets preserve the answer and other snapshots across restart", async (t) => {
	const { home, workspace } = await fixture(t);
	const ignored =
		"`[file:out/inline]`\n```md\n[file:out/fenced]\n```\n[download](out/linked) [file:out/linked](out/linked)";
	const rejected = [
		"out/../private",
		"out/a//b",
		"out/a b",
		"out/a\\b",
		"out/symlink",
		"out/parent/private",
		"out/gone",
		"out/big",
		"out/extra",
	];
	const raw = `Result ${marker("out/missing")} ${marker("out/value")} ${marker("out/value")} ${rejected.map(marker).join(" ")} ${marker("out/too-many")}\n${ignored}`;
	const { agent } = await createAgent({
		home,
		faux: [raw],
		files: { maxFileBytes: 4, maxMessageBytes: 3, maxMessageFiles: 2 + rejected.length },
	});
	let projected: string;
	try {
		const out = join(workspace, "out");
		for (const name of ["value", "linked", "inline", "fenced", "extra"]) await writeFile(join(out, name), bytes);
		await writeFile(join(workspace, "private"), "secret");
		await symlink(join(workspace, "private"), join(out, "symlink"));
		await symlink(workspace, join(out, "parent"), "dir");
		await writeFile(join(out, "big"), new Uint8Array(5));
		await writeFile(join(out, "too-many"), new Uint8Array());
		const watch = await agent.watch(context());
		const ready = Promise.withResolvers<string>();
		let pending = false;
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			const answer = text(call.value.entries.at(-1));
			if (typeof answer !== "string" || !answer.startsWith("Result ")) return;
			pending ||= answer.includes("[file pending]");
			if (answer.includes("[file:out/value]")) ready.reject(new Error("public watch leaked the export marker"));
			if (/\[file:[0-9a-f-]{36}\]/.test(answer)) {
				assert.deepEqual((await agent.files.get(outboundId(answer))).bytes, bytes);
				ready.resolve(answer);
			}
		});
		void watch.closed.then(() => ready.reject(new Error("Export never delivered")));
		const submission = await agent.submit("Export", "followUp");
		assert.equal((await submission.wait(context())).status, "done");
		projected = await ready.promise;
		assert.equal(pending, true);
		const id = outboundId(projected);
		assert.equal(
			projected,
			`Result [file unavailable] ${marker(id)} ${marker(id)} ${rejected.map(() => "[file unavailable]").join(" ")} [file unavailable]\n${ignored}`,
		);
		assert.deepEqual(watch.value.entries, await agent.entries());
		assert.equal(
			text((await agent.conversation.entries({ order: "ascending" }, 50, undefined, context())).items.at(-1)),
			raw,
		);
		await watch.stop();
		await rm(join(out, "value"));
	} finally {
		await agent.close();
	}
	const { agent: reopened } = await createAgent({ home, faux: true, files: { maxFileBytes: 1 } });
	try {
		assert.equal(text((await reopened.entries()).at(-1)), projected);
		const id = outboundId(projected);
		assert.deepEqual(await reopened.files.resolve(id), {
			kind: "snapshot",
			id,
			name: "value",
			mediaType: "application/octet-stream",
			size: bytes.length,
		});
		assert.deepEqual((await reopened.files.get(id)).bytes, bytes);
	} finally {
		await reopened.close();
	}
});

test("tool results and continued answers do not export; a symlinked out directory is refused", async (t) => {
	const { home, workspace, dbPath } = await fixture(t);
	const keepGoing = defineExtension({
		name: "answer-continues",
		hooks: [
			hook(GenerationTask, {
				onYield(answer) {
					return answer.content.some((part) => part.type === "text" && part.text.startsWith("Continue"))
						? { continue: "Keep going" }
						: undefined;
				},
			}),
		],
	});
	const intermediate = "Continue [file:out/a]";
	const { agent } = await createAgent({
		home,
		tools: { maxDeclared: 12 },
		faux: [
			{ call: "bash", arguments: { command: "printf '[file:out/a]'" } },
			intermediate,
			"Done [file:out/a]",
			"Again [file:out/a]",
		],
		extensions: [keepGoing],
	});
	try {
		const out = join(workspace, "out");
		await writeFile(join(out, "a"), bytes);
		const submission = await agent.submit("Export", "followUp");
		assert.equal((await submission.wait(context())).status, "done");
		await agent.conversation.waitForIdle(context());
		const entries = await agent.entries();
		assert.ok(entries.some((entry) => text(entry) === intermediate));
		assert.deepEqual((await agent.files.get(outboundId(String(text(entries.at(-1)))))).bytes, bytes);
		await rename(out, `${out}-saved`);
		await symlink(`${out}-saved`, out, "dir");
		await agent.submit("Export again", "followUp");
		await agent.conversation.waitForIdle(context());
		assert.equal(text((await agent.entries()).at(-1)), "Again [file unavailable]");
		const db = new DatabaseSync(dbPath);
		try {
			assert.equal(db.prepare("SELECT COUNT(*) AS n FROM answers").get()?.n, 2);
		} finally {
			db.close();
		}
	} finally {
		await agent.close();
	}
});

test("an export that fails before resolution is unavailable in live and reopened views", async (t) => {
	const { home, workspace } = await fixture(t);
	const exec = DatabaseSync.prototype.exec;
	const fault = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
		if (sql === "BEGIN IMMEDIATE" && this.prepare("SELECT 1 FROM sqlite_master WHERE name = 'answers'").get()) {
			throw new Error("fixture: failed to start the snapshot transaction");
		}
		return exec.call(this, sql);
	});
	const { agent } = await createAgent({ home, faux: ["Done [file:out/a]"] });
	try {
		await writeFile(join(workspace, "out", "a"), bytes);
		const watch = await agent.watch(context());
		const delivered = Promise.withResolvers<void>();
		watch.start(async (call) => {
			if (call.kind === "value" && text(call.value.entries.at(-1)) === "Done [file unavailable]")
				delivered.resolve();
		});
		void watch.closed.then(() => delivered.reject(new Error("Missing unavailable frame")));
		const submission = await agent.submit("Export", "followUp");
		assert.equal((await submission.wait(context())).status, "done");
		await delivered.promise;
		assert.deepEqual(await agent.entries(), watch.value.entries);
		await watch.stop();
	} finally {
		fault.mock.restore();
		await agent.close();
	}
	const { agent: reopened } = await createAgent({ home, faux: true });
	try {
		assert.equal(text((await reopened.entries()).at(-1)), "Done [file unavailable]");
	} finally {
		await reopened.close();
	}
});

test("a fresh memory transcript cannot reuse a file resolution from the same home", async (t) => {
	const { home, workspace } = await fixture(t);
	const run = async (value: number) => {
		const { agent } = await createAgent({ home, storage: "memory", faux: ["Done [file:out/a]"] });
		try {
			await writeFile(join(workspace, "out", "a"), Uint8Array.of(value));
			await agent.submit("Export", "followUp");
			await agent.conversation.waitForIdle(context());
			const id = outboundId(String(text((await agent.entries()).at(-1))));
			assert.deepEqual((await agent.files.get(id)).bytes, Uint8Array.of(value));
			return id;
		} finally {
			await agent.close();
		}
	};
	assert.notEqual(await run(1), await run(2));
});

for (const checkpoint of ["reading", "committed"] as const)
	test(
		`recovery after interruption while ${checkpoint} does not export replacement bytes`,
		{ timeout: 25_000 },
		async (t) => {
			const { home, workspace, dbPath } = await fixture(t);
			const child = fork(new URL("./file-crash.mts", import.meta.url), [home, checkpoint], {
				stdio: ["ignore", "inherit", "inherit", "ipc"],
			});
			try {
				const result = await Promise.race([once(child, "message"), once(child, "exit")]);
				assert.equal(result[0], checkpoint);
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					const done = once(child, "exit");
					child.kill("SIGKILL");
					await done;
				}
			}
			const persisted = new DatabaseSync(dbPath);
			const storedId = persisted.prepare("SELECT id FROM files").get()?.id;
			persisted.close();
			assert.equal(typeof storedId === "string", checkpoint === "committed");
			await writeFile(join(workspace, "out", "value"), "replacement");
			const { agent } = await createAgent({ home, faux: true });
			try {
				await agent.conversation.waitForIdle(context());
				assert.equal(
					text((await agent.entries()).at(-1)),
					typeof storedId === "string" ? `Export ${marker(storedId)}` : "Export [file unavailable]",
				);
				if (typeof storedId === "string") assert.deepEqual((await agent.files.get(storedId)).bytes, bytes);
				const watch = await agent.watch(context());
				assert.deepEqual(watch.value.entries, await agent.entries());
				await watch.stop();
				const db = new DatabaseSync(dbPath);
				try {
					assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files").get()?.n, checkpoint === "committed" ? 1 : 0);
					assert.equal(db.prepare("SELECT COUNT(*) AS n FROM answers").get()?.n, 1);
				} finally {
					db.close();
				}
			} finally {
				await agent.close();
			}
		},
	);
