import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createAgent, SendConflictError, type SendIntent, UserEntry } from "../index.ts";

const context = (): Context => ({ ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(20_000) });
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

test("a retry after an ambiguous lost response returns the original admission and references", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const first = await agent.send(input(files), context());
		// The admission committed; the caller never saw this response.
		const retry = await agent.send(input(files), context());
		assert.equal(retry.replayed, true);
		assert.equal(retry.submissionId, first.submissionId);
		assert.deepEqual(retry.attachments, files);
		assert.deepEqual(retry.attachments, first.attachments);
	} finally {
		await agent.close();
	}
});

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

test("a deliberate repeat of the identical frozen input returns the same admission", async (t) => {
	const { home } = await fixture(t);
	const { agent } = await createAgent({ home, faux: true });
	try {
		const files = await attachments(agent);
		const first = await agent.send(input(files), context());
		await agent.conversation.waitForIdle(context());
		const again = await agent.send(input(files), context());
		assert.equal(again.replayed, true);
		assert.equal(again.submissionId, first.submissionId);
		assert.deepEqual(again.attachments, first.attachments);
		assert.equal(await users(agent), 1);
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

test("a reopened backend still returns the original admission and references", async (t) => {
	const { home } = await fixture(t);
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
	const second = await createAgent({ home, faux: true });
	try {
		const retry = await second.agent.send(input(refs), context());
		assert.equal(retry.replayed, true);
		assert.equal(retry.submissionId, receipt.submissionId);
		assert.deepEqual(retry.attachments, refs);
	} finally {
		await second.agent.close();
	}
});
