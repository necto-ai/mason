import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createAgent, FileTransferError, SendConflictError, type SendIntent, UserEntry } from "../index.ts";

const context = () => withAbortSignal(AbortSignal.timeout(20_000), BACKGROUND_CONTEXT);
const marker = (id: string) => `[file:${id}]`;

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const home = await mkdtemp(join(tmpdir(), "mason-send-intent-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	return { home, files: join(home, "service", "data", "files.sqlite") };
}

async function attachments(agent: Awaited<ReturnType<typeof createAgent>>["agent"]) {
	const first = await agent.files.put({ name: "one.txt", mediaType: "text/plain", bytes: Uint8Array.of(1, 2, 3) });
	const second = await agent.files.put({ name: "two.bin", bytes: Uint8Array.of(4, 5) });
	return [first, second] as const;
}

const input = (
	files: readonly { id: string; name: string; mediaType: string; size: number }[],
	over: Partial<SendIntent> = {},
): SendIntent => ({
	intentId: "intent-9",
	text: `Review ${marker(files[0]!.id)} and ${marker(files[1]!.id)}`,
	mode: "followUp",
	attachments: files,
	...over,
});

const users = async (agent: Awaited<ReturnType<typeof createAgent>>["agent"]) =>
	(await agent.entries()).filter(UserEntry.is).length;

for (const stage of ["before", "after"] as const) {
	test(`interruption ${stage} the admission commit leaves no admission or one replayable receipt`, async (t) => {
		const { home } = await fixture(t);
		const child = fork(new URL("./send-crash.mts", import.meta.url), [home, stage], {
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		});
		const exited = once(child, "exit");
		let id: number;
		try {
			const [message] = await Promise.race([
				once(child, "message", { signal: AbortSignal.timeout(10_000) }),
				exited,
			]);
			assert.equal(message?.stage, stage);
			assert.equal(typeof message.id, "number");
			id = message.id;
		} finally {
			child.kill("SIGKILL");
			await exited;
		}
		const { agent } = await createAgent({ home, faux: true });
		try {
			const intent = { intentId: "interrupted", text: "Send once", mode: "followUp" } as const;
			const receipt = await agent.send(intent, context());
			assert.equal(receipt.replayed, stage === "after");
			if (stage === "after") assert.equal(receipt.submissionId, id);
			assert.deepEqual(await agent.send(intent, context()), { ...receipt, replayed: true });
			await agent.conversation.waitForIdle(context());
			assert.equal(await users(agent), 1);
		} finally {
			await agent.close();
		}
	});
}

test("simultaneous duplicates make exactly one admission and share the receipt", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const [left, right] = await Promise.all([
			agent.send(input(files), context()),
			agent.send(input(files), context()),
		]);
		assert.equal(left.submissionId, right.submissionId);
		assert.deepEqual(left.attachments, files);
		assert.deepEqual(right.attachments, files);
		assert.deepEqual([left.replayed, right.replayed].sort(), [false, true]);
		await agent.conversation.waitForIdle(context());
		assert.equal(await users(agent), 1);
	} finally {
		await agent.close();
	}
});

test("changed text, mode, or attachments is a conflict and leaves the original admission alone", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const first = await agent.send(input(files), context());
		await agent.conversation.waitForIdle(context());
		const before = await agent.entries();
		const third = await agent.files.put({ name: "three.bin", bytes: Uint8Array.of(9) });
		for (const changed of [
			input(files, { text: "Something else" }),
			input(files, { mode: "steer" }),
			input(files, { attachments: [files[1], files[0]] }),
			input(files, { attachments: [files[0], third] }),
		]) {
			await assert.rejects(agent.send(changed, context()), SendConflictError);
		}
		const repeat = await agent.send(input(files), context());
		assert.equal(repeat.replayed, true);
		assert.equal(repeat.submissionId, first.submissionId);
		assert.deepEqual(repeat.attachments, files);
		assert.deepEqual(await agent.entries(), before);
	} finally {
		await agent.close();
	}
});

test("only one of two concurrent differing payloads binds an intent ID", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const intent = { intentId: "concurrent", text: "One", mode: "followUp" } as const;
		const changed = { ...intent, text: "Two" };
		const results = await Promise.allSettled([agent.send(intent, context()), agent.send(changed, context())]);
		const winner = results.findIndex((result) => result.status === "fulfilled");
		assert.notEqual(winner, -1);
		const accepted = results[winner]!;
		const refused = results[1 - winner]!;
		assert.equal(accepted.status, "fulfilled");
		assert.equal(refused.status, "rejected");
		assert.ok(refused.reason instanceof SendConflictError);
		assert.deepEqual(await agent.send(winner === 0 ? intent : changed, context()), {
			...accepted.value,
			replayed: true,
		});
		await agent.conversation.waitForIdle(context());
		assert.equal(await users(agent), 1);
	} finally {
		await agent.close();
	}
});

test("send snapshots text, mode, intent ID and nested attachment data before yielding", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const original = input(files);
		const mutable = { ...original, attachments: files.map((file) => ({ ...file })) };
		const pending = agent.send(mutable, context());
		mutable.intentId = "other-id";
		mutable.text = "Not the original";
		mutable.mode = "steer";
		mutable.attachments[0]!.name = "other.txt";
		mutable.attachments.reverse();
		const first = await pending;
		assert.deepEqual(first.attachments, files);
		assert.deepEqual(await agent.send(original, context()), { ...first, replayed: true });
		await agent.conversation.waitForIdle(context());
		const entries = (await agent.entries()).filter(UserEntry.is);
		assert.deepEqual(
			entries.map((entry) => entry.model?.[0]?.content),
			[original.text],
		);
	} finally {
		await agent.close();
	}
});

test("first admission requires canonical metadata for the active markers in their first-appearance order", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const [first, second] = await attachments(agent);
		const text = `Skip \`${marker(second.id)}\`, then ${marker(first.id)} ${marker(first.id)} ${marker(second.id)}`;
		const intent = input([first, second], { text });
		for (const files of [undefined, [first], [second, first], [{ ...first, name: "untrusted.txt" }, second]]) {
			await assert.rejects(agent.send({ ...intent, attachments: files }, context()), TypeError);
		}
		assert.equal(await users(agent), 0);
		const result = await agent.send(intent, context());
		assert.equal(result.replayed, false);
		assert.deepEqual(result.attachments, [first, second]);
	} finally {
		await agent.close();
	}
});

test("send request IDs are separate from raw Pi request IDs and unpaired admissions fail closed", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const submit = (requestId: string) =>
			agent.conversation.submit({ type: "input", content: "Existing input", requestId }, context());
		const raw = await submit("service-event:fixture");
		const receipt = await agent.send(
			{ intentId: "service-event:fixture", text: "New input", mode: "followUp" },
			context(),
		);
		assert.notEqual(receipt.submissionId, raw.id);
		await submit("mason.send:unpaired");
		await assert.rejects(
			agent.send({ intentId: "unpaired", text: "Never admitted", mode: "followUp" }, context()),
			/record does not match/,
		);
		await agent.conversation.waitForIdle(context());
		assert.equal(await users(agent), 3);
	} finally {
		await agent.close();
	}
});

test("a replay allocates no duplicate durable attachment records", async (t) => {
	const { home, files: dbPath } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const count = () => {
			const db = new DatabaseSync(dbPath);
			try {
				return Number(db.prepare("SELECT count(*) AS n FROM files").get()?.n);
			} finally {
				db.close();
			}
		};
		assert.equal(count(), 2);
		await agent.send(input(files), context());
		await agent.send(input(files), context());
		await agent.send(input(files), context());
		assert.equal(count(), 2);
	} finally {
		await agent.close();
	}
});

test("a reopened backend replays a historical receipt even after its files expire", async (t) => {
	const { home, files } = await fixture(t);
	const first = await createAgent({ home, faux: true });
	let receipt: Awaited<ReturnType<typeof first.agent.send>>;
	let refs: Awaited<ReturnType<typeof attachments>>;
	try {
		refs = await attachments(first.agent);
		receipt = await first.agent.send(input(refs), context());
		await first.agent.conversation.waitForIdle(context());
	} finally {
		await first.agent.close();
	}
	const db = new DatabaseSync(files);
	try {
		db.exec("UPDATE files SET expires = 0");
	} finally {
		db.close();
	}
	const second = await createAgent({ home, faux: true });
	try {
		await assert.rejects(second.agent.files.get(refs[0].id), { code: "expired" });
		await assert.rejects(second.agent.send(input(refs, { mode: "steer" }), context()), SendConflictError);
		await assert.rejects(second.agent.send(input(refs, { intentId: "new-intent" }), context()), {
			name: FileTransferError.name,
			code: "expired",
		});
		const retry = await second.agent.send(input(refs), context());
		assert.equal(retry.replayed, true);
		assert.equal(retry.submissionId, receipt.submissionId);
		assert.deepEqual(retry.attachments, refs);
		assert.equal(await users(second.agent), 1);
	} finally {
		await second.agent.close();
	}
});
