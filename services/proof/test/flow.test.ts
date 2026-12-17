import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultObservation, fixture, makePr, REPO, SHA1 } from "./helpers.ts";

test("one run per PR: duplicate webhooks are idempotent, report stays one edited comment, one check per SHA", async (t) => {
	const f = await fixture(t);
	const event = {
		kind: "pull_request" as const,
		action: "opened" as const,
		triggerId: "delivery-1",
		pr: makePr(),
	};
	const first = await f.service.handleEvent(event);
	assert.equal(first.accepted, true);
	const duplicate = await f.service.handleEvent(event);
	assert.equal(duplicate.accepted, false);
	assert.match(duplicate.reason, /duplicate/);
	assert.equal(f.store.listRuns(REPO, 7).length, 1);

	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	assert.equal(outcome?.conclusion, "success");
	assert.equal(f.store.listRuns(REPO, 7)[0]?.status, "published");

	const comments = f.github.commentsFor(REPO, 7);
	assert.equal(comments.length, 1);
	const body = comments[0]!.body;
	assert.match(body, /## Proof — Passed for necto-ai\/demo#7/);
	assert.match(body, /### Main claim/);
	assert.match(body, /\*\*Greeting changes from old to new\*\* — `Matches`/);
	assert.match(body, /Observed — before/);
	assert.match(body, /old greeting/);
	assert.match(body, /Observed — after/);
	assert.match(body, /new greeting/);
	assert.match(body, /Inference \(separate from observation\)/);
	assert.match(body, /Verdict:/);
	assert.match(body, /!\[before\.png\]\(https:\/\/proof\.example\/artifacts\/a_/);
	assert.match(body, /Evidence for commit `1111111111111111111111111111111111111111`/);
	assert.match(body, /Services stubbed: analytics; not run: email/);
	assert.ok(body.indexOf("### Main claim") < body.indexOf("### Supporting claims"));
	const checks = f.github.checksFor(REPO, SHA1);
	assert.equal(checks.length, 1);
	assert.equal(checks[0]!.conclusion, "success");
	assert.match(checks[0]!.title, /Proof — Passed/);

	// An explicit request on the same head runs again but edits the same comment and check.
	const explicit = await f.service.handleEvent({
		kind: "comment",
		triggerId: "comment-1",
		repo: REPO,
		number: 7,
		commentId: "c-1",
		body: "@proof prove it please check the happy path again",
		actor: "writer",
	});
	assert.equal(explicit.accepted, true);
	const second = await f.service.runNext("worker-1");
	assert.equal(second?.verdict, "Passed");
	assert.equal(f.seen.at(-1)?.notes, "please check the happy path again");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1, "report comment edited in place");
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1, "check run updated in place for the same SHA");
	assert.equal(f.github.commentsFor(REPO, 7)[0]!.body, f.store.getRun(second!.runId)!.reportBody);
	assert.ok(f.github.calls.includes("updateComment"));
	assert.ok(f.github.calls.includes("updateCheckRun"));

	// Duplicate comment delivery is ignored.
	const duplicateComment = await f.service.handleEvent({
		kind: "comment",
		triggerId: "comment-1",
		repo: REPO,
		number: 7,
		commentId: "c-1",
		body: "@proof prove it please check the happy path again",
		actor: "writer",
	});
	assert.equal(duplicateComment.accepted, false);
	assert.match(duplicateComment.reason, /duplicate/);
});

test("an automatic event on an already published head starts no second run", async (t) => {
	const f = await fixture(t);
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "delivery-open",
		pr: makePr(),
	});
	await f.service.runNext("worker-1");
	const before = f.store.listRuns(REPO, 7).length;
	const reopened = await f.service.handleEvent({
		kind: "pull_request",
		action: "reopened",
		triggerId: "delivery-reopen",
		pr: makePr(),
	});
	assert.equal(reopened.accepted, false);
	assert.match(reopened.reason, /same head already/);
	assert.equal(f.store.listRuns(REPO, 7).length, before);
});

test("explicit requests from write access bypass automatic skip rules; other readers are rejected", async (t) => {
	const f = await fixture(t, {
		pr: makePr({
			files: [{ path: "dist/app.js", generated: true }],
			commits: [{ sha: SHA1, message: "Regenerate bundle" }],
		}),
	});
	const opened = await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "delivery-generated",
		pr: f.pr,
	});
	assert.equal(opened.accepted, true);
	assert.equal(opened.skipReason, "generated files only");
	const skipped = f.store.listRuns(REPO, 7)[0]!;
	assert.equal(skipped.status, "skipped");
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "skipped");
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.commentsFor(REPO, 7).length, 1, "first skip still owns one report comment");
	assert.match(f.github.commentsFor(REPO, 7)[0]!.body, /Skipped/);

	const reader = await f.service.handleEvent({
		kind: "comment",
		triggerId: "comment-reader",
		repo: REPO,
		number: 7,
		commentId: "c-reader",
		body: "@proof prove it",
		actor: "reader",
	});
	assert.equal(reader.accepted, false);
	assert.match(reader.reason, /write access/);
	assert.equal(f.store.listRuns(REPO, 7).length, 1);

	const writer = await f.service.handleEvent({
		kind: "comment",
		triggerId: "comment-writer",
		repo: REPO,
		number: 7,
		commentId: "c-writer",
		body: "@proof prove it because the generated behavior matters",
		actor: "writer",
	});
	assert.equal(writer.accepted, true);
	assert.equal(f.store.nextQueuedRun()?.notes, "because the generated behavior matters");
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	assert.equal(f.seen.at(-1)?.notes, "because the generated behavior matters");
	assert.equal(f.github.commentsFor(REPO, 7).length, 1, "same report comment edited in place");
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1, "same check per SHA updated");
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "success");
	assert.equal(f.seen.at(-1)?.priorClaims?.length, 0);
});

test("a differing main claim fails the check and is called out in the report", async (t) => {
	const f = await fixture(t, {
		handler: (request) =>
			request.claimId === "main" && request.role === "after"
				? { exitCode: 0, output: "other greeting" }
				: defaultObservation(request),
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "delivery-differs",
		pr: f.pr,
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Failed");
	assert.equal(outcome?.conclusion, "failure");
	assert.match(outcome!.reportBody!, /`Differs`/);
	assert.match(outcome!.reportBody!, /\*\*Claim differs:\*\*/);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "failure");
});

test("an invalid plan ends neutral and never passes", async (t) => {
	const f = await fixture(t, {
		claims: [
			{
				...(() => {
					const claim = { ...requireClaims()[0]! };
					return claim;
				})(),
				role: "supporting",
			},
		],
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "delivery-invalid-plan",
		pr: f.pr,
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Neutral");
	assert.equal(outcome?.conclusion, "neutral");
	assert.match(outcome!.reportBody!, /planning failed: Plan must have exactly one main claim/);
	assert.equal(f.sandbox.creates.length, 0);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
});

function requireClaims() {
	return [
		{
			id: "main",
			role: "main" as const,
			text: "Greeting changes",
			evidence: "ui" as const,
			plan: "Open page",
			scenario: { expectsBefore: { contains: "old" }, expectsAfter: { contains: "new" } },
		},
	];
}
