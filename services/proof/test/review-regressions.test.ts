import assert from "node:assert/strict";
import { test } from "node:test";
import { ArtifactStore, ProofStore } from "../index.ts";
import { defaultObservation, fixture, makePr, REPO, SHA1, SHA2, SHA3 } from "./helpers.ts";

function mainWithoutAffects() {
	const claim = { ...baselineMain() };
	delete (claim.scenario as { affects?: string[] }).affects;
	return claim;
}

function baselineMain() {
	return {
		id: "main",
		role: "main" as const,
		text: "Greeting changes from old to new",
		evidence: "ui" as const,
		plan: "Open the page and read the greeting",
		scenario: {
			affects: ["src/**"],
			expectsBefore: { contains: "old" },
			expectsAfter: { contains: "new" },
		},
	};
}

test("a skipped push during an active run does not queue an older stale pending head", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started!: () => void;
	const inFlight = new Promise<void>((resolve) => {
		started = resolve;
	});
	const f = await fixture(t, {
		claims: [baselineMain()],
		handler: async (request, _input, sessionIndex) => {
			if (sessionIndex === 0) {
				started();
				await gate;
			}
			return defaultObservation(request);
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "skip-active-open",
		pr: makePr(),
	});
	const running = f.service.runNext("worker-1");
	await inFlight;
	const pr2 = makePr({
		headSha: SHA2,
		baseSha: SHA1,
		pushFiles: [{ path: "src/greeting.ts" }],
		pushCommits: [{ sha: SHA2, message: "Pending push" }],
	});
	f.github.setPullRequest(pr2);
	const pending = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "skip-active-push2",
		pr: pr2,
	});
	assert.equal(pending.pending, true);
	assert.equal(f.store.getPr(REPO, 7)?.pendingSha, SHA2);
	const pr3 = makePr({
		headSha: SHA3,
		baseSha: SHA1,
		pushFiles: [{ path: "dist/app.js", generated: true }],
		pushCommits: [{ sha: SHA3, message: "Regenerate bundle" }],
	});
	f.github.setPullRequest(pr3);
	const skipped = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "skip-active-push3",
		pr: pr3,
	});
	assert.equal(skipped.skipReason, "generated files only");
	assert.equal(f.store.getPr(REPO, 7)?.pendingSha, undefined);
	release();
	const first = await running;
	assert.equal(first?.status, "published");
	assert.equal(
		f.store.listRuns(REPO, 7).some((run) => run.headSha === SHA2),
		false,
	);
	assert.equal(f.github.checksFor(REPO, SHA2).length, 0);
	assert.equal(await f.service.runNext("worker-1"), undefined);
	assert.equal(f.github.checksFor(REPO, SHA3).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA3)[0]!.conclusion, "skipped");
});

test("a prior claim with no affects paths counts as related, so docs-only push is not skipped", async (t) => {
	const f = await fixture(t, { claims: [mainWithoutAffects()] });
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "related-open",
		pr: makePr(),
	});
	assert.equal((await f.service.runNext("worker-1"))?.verdict, "Passed");
	const pr2 = makePr({
		headSha: SHA2,
		baseSha: SHA1,
		pushFiles: [{ path: "docs/guide.md", docsOnly: true }],
		pushCommits: [{ sha: SHA2, message: "Update docs" }],
	});
	f.github.setPullRequest(pr2);
	const push = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "related-docs",
		pr: pr2,
	});
	assert.equal(push.skipReason, undefined);
	assert.equal(push.accepted, true);
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	assert.equal(f.sandbox.creates.length, 2, "related main claim was exercised again");
	assert.equal(f.github.checksFor(REPO, SHA2).length, 1);
});

test("concurrent outbox flushes are serialized and create one report comment", async (t) => {
	const f = await fixture(t);
	let creates = 0;
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const original = f.github.createComment.bind(f.github);
	f.github.createComment = async (repo, number, body) => {
		creates++;
		started.resolve();
		await gate.promise;
		return original(repo, number, body);
	};
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "concurrent-outbox",
		pr: f.pr,
	});
	const run = f.service.runNext("worker-1");
	await started.promise;
	const extra = f.service.flushOutbox();
	gate.resolve();
	await Promise.all([run, extra]);
	assert.equal(creates, 1);
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
});

test("while running, the report fills in after the main claim finishes and keeps one comment/check", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let helpStarted!: () => void;
	const helpRunning = new Promise<void>((resolve) => {
		helpStarted = resolve;
	});
	const f = await fixture(t, {
		handler: async (request) => {
			if (request.claimId === "help" && request.role === "before") {
				helpStarted();
				await gate;
			}
			return defaultObservation(request);
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "incremental-open",
		pr: f.pr,
	});
	const running = f.service.runNext("worker-1");
	await helpRunning;
	const run = f.store.listRuns(REPO, 7)[0]!;
	assert.equal(run.status, "running");
	const partialComments = f.github.commentsFor(REPO, 7);
	assert.equal(partialComments.length, 1, "report posted after the main claim was observed");
	assert.match(partialComments[0]!.body, /Greeting changes from old to new\*\* — `Matches`/);
	assert.match(partialComments[0]!.body, /Help remains reachable\*\* — `Pending`/);
	const partialCheckId = f.github.checksFor(REPO, SHA1)[0]!.id;
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
	release();
	const outcome = await running;
	assert.equal(outcome?.verdict, "Passed");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.id, partialCheckId);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "success");
});

test("artifact MIME is derived from its kind, not from sandbox-supplied content type", () => {
	const store = ProofStore.memory();
	try {
		const artifacts = new ArtifactStore({
			store,
			baseUrl: "https://proof.example",
			key: "k".repeat(24),
			repo: REPO,
			number: 1,
			runId: "run",
			secretValues: [],
		});
		const html = artifacts.put(
			{ kind: "text", name: "payload.html", mime: "text/html", text: "<script>alert(1)</script>" },
			1,
		);
		assert.equal(html.mime, "text/plain");
		const fakeImage = artifacts.put(
			{ kind: "screenshot", name: "x.png", mime: "image/svg+xml", bytes: Uint8Array.from([1]) },
			1,
		);
		assert.equal(fakeImage.mime, "image/png");
	} finally {
		store.close();
	}
});
