import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimDraft } from "../index.ts";
import { defaultObservation, fixture, makePr, REPO, SHA1, SHA2, SHA3, SHA4 } from "./helpers.ts";

function claimMain(): ClaimDraft {
	return {
		id: "main",
		role: "main",
		text: "Greeting changes from old to new",
		evidence: "ui",
		plan: "Open the page and read the greeting",
		scenario: {
			description: "Open page in Chromium",
			affects: ["src/**"],
			expectsBefore: { contains: "old" },
			expectsAfter: { contains: "new" },
		},
	};
}

function claimHelp(): ClaimDraft {
	return {
		id: "help",
		role: "supporting",
		text: "Help remains reachable",
		evidence: "api",
		plan: "Request GET /help",
		scenario: {
			affects: ["assets/**"],
			expectsBefore: { contains: "help" },
			expectsAfter: { contains: "help" },
		},
	};
}

function claimRetire(): ClaimDraft {
	return {
		id: "retire",
		role: "supporting",
		text: "Old transitional claim",
		evidence: "test",
		plan: "Run the transitional check",
		scenario: {
			affects: ["src/**"],
			expectsBefore: { contains: "before" },
			expectsAfter: { contains: "after" },
		},
	};
}

function claimBadge(): ClaimDraft {
	return {
		id: "badge",
		role: "supporting",
		text: "Show the new badge",
		evidence: "test",
		plan: "Assert badge text",
		scenario: {
			affects: ["src/**"],
			expectsBefore: { notContains: "badge" },
			expectsAfter: { contains: "badge" },
		},
	};
}

test("push: carried forward, rechecked, retired and new claims; skip untouched push after passed", async (t) => {
	const f = await fixture(t, {
		claims: (input) =>
			input.pr.headSha === SHA1
				? [claimMain(), claimHelp(), claimRetire()]
				: [claimMain(), claimHelp(), claimBadge()],
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "push-open",
		pr: makePr(),
	});
	const first = await f.service.runNext("worker-1");
	assert.equal(first?.verdict, "Passed");
	assert.equal(f.sandbox.creates.length, 1);
	const firstCalls = f.sandbox.calls.length;
	assert.equal(firstCalls, 6, "three claims run before and after");

	const pr2 = makePr({
		headSha: SHA2,
		baseSha: SHA1,
		files: [{ path: "src/greeting.ts" }, { path: "docs/help.md", docsOnly: true }],
		pushFiles: [{ path: "src/greeting.ts" }],
		pushCommits: [{ sha: SHA2, message: "Update greeting" }],
		commits: [
			{ sha: SHA1, message: "Change greeting" },
			{ sha: SHA2, message: "Update greeting" },
		],
	});
	f.github.setPullRequest(pr2);
	const pushResult = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "push-sha2",
		pr: pr2,
	});
	assert.equal(pushResult.accepted, true);
	const second = await f.service.runNext("worker-1");
	assert.equal(second?.verdict, "Passed");
	assert.equal(f.sandbox.creates.length, 2, "one fresh sandbox per run");
	const newCalls = f.sandbox.calls.slice(firstCalls);
	assert.deepEqual(
		newCalls.map((call) => `${call.request.claimId}:${call.request.role}`),
		["main:before", "main:after", "badge:before", "badge:after"],
		"affected and new claims rechecked; unaffected help carried forward; omitted retire is retired",
	);
	const run2 = f.store.getRun(second!.runId)!;
	const report2 = f.github.commentsFor(REPO, 7)[0]!.body;
	assert.match(report2, /Greeting changes from old to new\*\* — `Matches`/);
	assert.equal(report2.includes("Old transitional claim"), false, "retired claim is no longer in the report");
	assert.match(report2, /Show the new badge\*\* — `Matches`/);
	assert.match(report2, /Help remains reachable\*\* — `Matches`.*evidence gathered on earlier commit `111/);
	assert.match(report2, /Evidence for commit `2222222222222222222222222222222222222222`/);
	assert.equal(f.seen.at(-1)?.priorClaims?.length, 3);
	assert.equal(
		f.store.listClaims(run2.id).some((claim) => claim.id === "retire"),
		false,
	);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA2).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA2)[0]!.conclusion, "success");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);

	// Docs-only push after a passed run with no related claim is skipped; the existing report stands.
	const pr3 = makePr({
		headSha: SHA3,
		baseSha: SHA2,
		files: [{ path: "src/greeting.ts" }, { path: "docs/guide.md", docsOnly: true }],
		pushFiles: [{ path: "docs/guide.md", docsOnly: true }],
		pushCommits: [{ sha: SHA3, message: "Document the greeting" }],
	});
	f.github.setPullRequest(pr3);
	const skipped = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "push-sha3",
		pr: pr3,
	});
	assert.equal(skipped.accepted, true);
	assert.equal(skipped.skipReason, "tests/docs only after a passed run");
	assert.equal(f.store.getRun(skipped.runId!)?.status, "skipped");
	const checks3 = f.github.checksFor(REPO, SHA3);
	assert.equal(checks3.length, 1);
	assert.equal(checks3[0]!.conclusion, "skipped");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	assert.equal(f.github.commentsFor(REPO, 7)[0]!.body.includes("Evidence for commit `22222222"), true);

	// Rebase-only push is skipped too and leaves no queued active run.
	const pr4 = makePr({
		headSha: SHA4,
		baseSha: SHA3,
		pushFiles: [],
		pushCommits: [{ sha: SHA4, message: "Rebase onto main" }],
	});
	f.github.setPullRequest(pr4);
	const rebase = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "push-sha4",
		pr: pr4,
	});
	assert.equal(rebase.skipReason, "rebase only");
	assert.equal(f.service.store.activeRun(REPO, 7), undefined);
});

test("dismiss and restore claim and report, with reasons, permission checked at handling time", async (t) => {
	const f = await fixture(t, {
		handler: (request) =>
			request.claimId === "main" && request.role === "after"
				? { exitCode: 0, output: "unexpected output" }
				: defaultObservation(request),
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "dismiss-open",
		pr: makePr(),
	});
	const failed = await f.service.runNext("worker-1");
	assert.equal(failed?.verdict, "Failed");
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "failure");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);

	const readerDismiss = await f.service.handleEvent({
		kind: "comment",
		triggerId: "dismiss-reader",
		repo: REPO,
		number: 7,
		commentId: "m-reader",
		body: "@proof dismiss claim main",
		actor: "reader",
	});
	assert.equal(readerDismiss.accepted, false);
	assert.equal(f.store.listDismissals(REPO, 7).length, 0);

	const dismiss = await f.service.handleEvent({
		kind: "comment",
		triggerId: "dismiss-main",
		repo: REPO,
		number: 7,
		commentId: "m-dismiss",
		body: "@proof dismiss claim main because the fixture is flaky",
		actor: "writer",
	});
	assert.equal(dismiss.accepted, true);
	const dismissRow = f.store.listDismissals(REPO, 7)[0]!;
	assert.equal(dismissRow.target, "claim:main");
	assert.equal(dismissRow.reason, "because the fixture is flaky");
	assert.equal(f.store.listDismissals(REPO, 7)[0]!.actor, "writer");
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	const dismissedBody = f.github.commentsFor(REPO, 7)[0]!.body;
	assert.match(dismissedBody, /`Dismissed`/);
	assert.match(dismissedBody, /because the fixture is flaky/);
	assert.match(dismissedBody, /Verdict: \*\*Neutral\*\*/);

	const duplicate = await f.service.handleEvent({
		kind: "comment",
		triggerId: "dismiss-main",
		repo: REPO,
		number: 7,
		commentId: "m-dismiss",
		body: "@proof dismiss claim main because the fixture is flaky",
		actor: "writer",
	});
	assert.equal(duplicate.accepted, false);
	assert.match(duplicate.reason, /duplicate/);

	const restore = await f.service.handleEvent({
		kind: "comment",
		triggerId: "restore-main",
		repo: REPO,
		number: 7,
		commentId: "m-restore",
		body: "@proof restore claim main",
		actor: "admin",
	});
	assert.equal(restore.accepted, true);
	assert.equal(f.store.listDismissals(REPO, 7).length, 0);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "failure");
	assert.match(f.github.commentsFor(REPO, 7)[0]!.body, /`Differs`/);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);

	const commentId = f.github.commentsFor(REPO, 7)[0]!.id;
	const reaction = await f.service.handleEvent({
		kind: "reaction",
		triggerId: "reaction-down",
		repo: REPO,
		number: 7,
		commentId,
		reaction: "-1",
		actor: "writer",
	});
	assert.equal(reaction.accepted, true);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
	assert.equal(f.store.listDismissals(REPO, 7)[0]!.target, "report");
	const duplicateReaction = await f.service.handleEvent({
		kind: "reaction",
		triggerId: "reaction-down",
		repo: REPO,
		number: 7,
		commentId,
		reaction: "-1",
		actor: "writer",
	});
	assert.equal(duplicateReaction.accepted, false);
	const restoreReport = await f.service.handleEvent({
		kind: "reaction",
		triggerId: "reaction-up",
		repo: REPO,
		number: 7,
		commentId,
		reaction: "+1",
		actor: "writer",
	});
	assert.equal(restoreReport.accepted, true);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "failure");

	// A claim dismissal persists across pushes and keeps the new head neutral until restored.
	await f.service.handleEvent({
		kind: "comment",
		triggerId: "dismiss-main-2",
		repo: REPO,
		number: 7,
		commentId: "m-dismiss-2",
		body: "@proof dismiss claim main",
		actor: "writer",
	});
	const pr2 = makePr({
		headSha: SHA2,
		baseSha: SHA1,
		pushFiles: [{ path: "src/greeting.ts" }],
		pushCommits: [{ sha: SHA2, message: "Try again" }],
	});
	f.github.setPullRequest(pr2);
	await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "push-dismissed",
		pr: pr2,
	});
	const pushed = await f.service.runNext("worker-1");
	assert.equal(pushed?.verdict, "Neutral");
	assert.equal(f.github.checksFor(REPO, SHA2)[0]!.conclusion, "neutral");
	assert.match(f.github.commentsFor(REPO, 7)[0]!.body, /`Dismissed`/);
	await f.service.handleEvent({
		kind: "comment",
		triggerId: "restore-main-2",
		repo: REPO,
		number: 7,
		commentId: "m-restore-2",
		body: "@proof restore claim main",
		actor: "writer",
	});
	assert.equal(f.github.checksFor(REPO, SHA2)[0]!.conclusion, "failure");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA2).length, 1);
});

test("a push during an active run finishes in-flight work for its SHA, collapses pending to newest, then starts the newest", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started!: () => void;
	const inFlight = new Promise<void>((resolve) => {
		started = resolve;
	});
	const f = await fixture(t, {
		claims: (input) =>
			input.pr.headSha === SHA2
				? [{ ...claimMain(), text: "Wrong sha 2 plan" }]
				: [{ ...claimMain(), text: `Greeting plan for ${input.pr.headSha.slice(0, 4)}` }],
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
		triggerId: "pending-open",
		pr: makePr(),
	});
	const firstRun = f.service.runNext("worker-1");
	await inFlight;
	const pr2 = makePr({
		headSha: SHA2,
		baseSha: SHA1,
		pushFiles: [{ path: "src/greeting.ts" }],
		pushCommits: [{ sha: SHA2, message: "Second push" }],
	});
	f.github.setPullRequest(pr2);
	const push2 = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "pending-push-2",
		pr: pr2,
	});
	assert.equal(push2.pending, true);
	assert.equal(f.store.getPr(REPO, 7)?.pendingSha, SHA2);
	const pr3 = makePr({
		headSha: SHA3,
		baseSha: SHA1,
		pushFiles: [{ path: "src/greeting.ts" }],
		pushCommits: [{ sha: SHA3, message: "Newest push" }],
	});
	f.github.setPullRequest(pr3);
	const push3 = await f.service.handleEvent({
		kind: "pull_request",
		action: "synchronize",
		triggerId: "pending-push-3",
		pr: pr3,
	});
	assert.equal(push3.pending, true);
	assert.equal(f.store.getPr(REPO, 7)?.pendingSha, SHA3);
	release();
	const first = await firstRun;
	assert.equal(first?.status, "published");
	const run1 = f.store.getRun(first!.runId)!;
	assert.equal(run1.headSha, SHA1);
	assert.match(run1.reportBody!, /Evidence for commit `1111111111111111111111111111111111111111`/);
	const queued = f.store.listRuns(REPO, 7).filter((run) => run.status === "queued");
	assert.equal(queued.length, 1);
	assert.equal(queued[0]!.headSha, SHA3, "older pending head SHA2 collapsed away");

	const second = await f.service.runNext("worker-1");
	assert.equal(second?.status, "published");
	const run3 = f.store.getRun(second!.runId)!;
	assert.equal(run3.headSha, SHA3);
	assert.match(run3.reportBody!, /Evidence for commit `3333333333333333333333333333333333333333`/);
	assert.equal(
		f.store.listRuns(REPO, 7).some((run) => run.headSha === SHA2),
		false,
	);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA2).length, 0);
	assert.equal(f.github.checksFor(REPO, SHA3).length, 1);
});
