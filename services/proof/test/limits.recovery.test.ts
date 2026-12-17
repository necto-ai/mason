import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ClaimDraft, SandboxObservation } from "../index.ts";
import { baselineClaims, defaultObservation, fixture, makePr, REPO, SHA1 } from "./helpers.ts";

function secretClaim(): ClaimDraft {
	return {
		id: "support",
		role: "supporting",
		text: "API-backed support check",
		evidence: "api",
		plan: "Request the authenticated endpoint",
		requires: ["secret:API_KEY", "config:START_CMD"],
		scenario: {
			affects: ["src/**"],
			expectsBefore: { contains: "before" },
			expectsAfter: { contains: "after" },
		},
	};
}

test("10 minute claim cutoff lets the in-flight claim finish and pauses remaining claims; paused leftovers do not fail a pass", async (t) => {
	let now = 1_000_000;
	const f = await fixture(t, {
		claims: baselineClaims(),
		clock: { now: () => now },
		limits: { claimCutoffMs: 100, hardCapMs: 10_000 },
		handler: (request) => {
			if (request.claimId === "main") now += 60;
			return defaultObservation(request);
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "cutoff-open",
		pr: makePr(),
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	const claims = f.store.listClaims(outcome!.runId!);
	const main = claims.find((claim) => claim.id === "main")!;
	const help = claims.find((claim) => claim.id === "help")!;
	assert.equal(main.state, "Matches");
	assert.equal(help.state, "Paused");
	assert.match(help.reason ?? "", /claim cutoff/);
	assert.deepEqual(
		f.sandbox.calls.map((call) => `${call.request.claimId}:${call.request.role}`),
		["main:before", "main:after"],
		"in-flight claim finished; next claim never started",
	);
	assert.match(outcome!.reportBody!, /1 Paused/);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "success");
});

test("60 minute hard cap aborts in-flight work, publishes partial evidence and never passes", async (t) => {
	const f = await fixture(t, {
		limits: { hardCapMs: 30, claimCutoffMs: 10_000 },
		handler: () => new Promise<SandboxObservation>(() => {}),
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "hard-open",
		pr: makePr(),
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Neutral");
	assert.equal(outcome?.conclusion, "neutral");
	const claims = f.store.listClaims(outcome!.runId!);
	assert.ok(claims.every((claim) => claim.state === "Not run"));
	assert.match(outcome!.reportBody!, /hard time limit/);
	assert.match(outcome!.reportBody!, /Evidence for commit `1111111111111111111111111111111111111111`/);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
});

test("missing secrets/config block with names only, saving values starts nothing, and the next trigger retries blocked while keeping matched", async (t) => {
	const f = await fixture(t, {
		claims: [baselineClaims()[0]!, secretClaim()],
		config: {
			repositories: {
				[REPO]: {
					secrets: { OTHER_SECRET: "other-secret-999" },
				},
			},
		},
		handler: (request) => {
			const base = defaultObservation(request);
			if (request.claimId === "main" && request.role === "after") {
				return {
					...base,
					output: "new greeting with other-secret-999",
					artifacts: [{ kind: "text", name: "log.txt", text: "token other-secret-999" }],
				};
			}
			return base;
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "missing-open",
		pr: makePr(),
	});
	const first = await f.service.runNext("worker-1");
	assert.equal(first?.verdict, "Neutral");
	assert.equal(first?.conclusion, "neutral");
	const firstClaims = f.store.listClaims(first!.runId!);
	assert.equal(firstClaims.find((claim) => claim.id === "main")!.state, "Matches");
	const blocked = firstClaims.find((claim) => claim.id === "support")!;
	assert.equal(blocked.state, "Blocked");
	assert.match(blocked.reason ?? "", /missing secrets: API_KEY/);
	assert.match(blocked.reason ?? "", /missing config: START_CMD/);
	assert.equal(first!.reportBody!.includes("other-secret-999"), false, "secret value is masked in report");
	assert.match(first!.reportBody!, /new greeting with \[masked\]/);
	assert.match(first!.reportBody!, /Blocked on missing secrets\/config/);
	assert.match(first!.reportBody!, /missing secrets: API_KEY/);
	assert.match(first!.reportBody!, /missing config: START_CMD/);
	const storedMain = firstClaims.find((claim) => claim.id === "main")!;
	assert.equal(storedMain.after!.output!.includes("other-secret-999"), false);
	assert.equal(storedMain.after!.artifacts[0]!.preview!.includes("other-secret-999"), false);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
	const mainCalls = f.sandbox.calls.filter((call) => call.request.claimId === "main").length;
	assert.equal(mainCalls, 2);

	// Saving the values in deployment config is not a trigger.
	(f.config.repositories[REPO] as { secrets?: Record<string, string>; config?: Record<string, string> }).secrets = {
		API_KEY: "secret-value-123",
		OTHER_SECRET: "other-secret-999",
	};
	(f.config.repositories[REPO] as { config?: Record<string, string> }).config = { START_CMD: "npm start" };
	assert.equal(f.store.activeRun(REPO, 7), undefined);
	assert.equal(f.store.listRuns(REPO, 7).length, 1);

	// The next explicit trigger retries the blocked claim and carries matched evidence forward on the same head.
	await f.service.handleEvent({
		kind: "comment",
		triggerId: "retry-blocked",
		repo: REPO,
		number: 7,
		commentId: "c-retry",
		body: "@proof prove it",
		actor: "writer",
	});
	const retried = await f.service.runNext("worker-1");
	assert.equal(retried?.verdict, "Passed");
	const retriedClaims = f.store.listClaims(retried!.runId!);
	assert.equal(retriedClaims.find((claim) => claim.id === "main")!.state, "Matches");
	assert.equal(retriedClaims.find((claim) => claim.id === "support")!.state, "Matches");
	assert.equal(
		f.sandbox.calls.filter((call) => call.request.claimId === "main").length,
		mainCalls,
		"matched claim kept",
	);
	assert.equal(
		f.sandbox.calls.filter((call) => call.request.claimId === "support").length,
		2,
		"blocked claim retried",
	);
	const create2 = f.sandbox.creates.at(-1)!;
	assert.equal(create2.env.API_KEY, "secret-value-123");
	assert.equal(create2.env.START_CMD, "npm start");
	assert.equal("OTHER_SECRET" in create2.env, false);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "success");
});

test("fork PRs receive no repository secrets; config is still explicit and secret names are reported without values", async (t) => {
	const forkClaim: ClaimDraft = {
		id: "main",
		role: "main",
		text: "Fork behaviour uses the API",
		evidence: "api",
		plan: "Call the fork endpoint",
		requires: ["secret:API_KEY"],
		scenario: { expectsBefore: { contains: "old" }, expectsAfter: { contains: "new" } },
	};
	const help: ClaimDraft = {
		id: "help",
		role: "supporting",
		text: "Help still works",
		evidence: "api",
		plan: "Read help",
		requires: ["config:START_CMD"],
		scenario: { expectsBefore: { contains: "help" }, expectsAfter: { contains: "help" } },
	};
	const f = await fixture(t, {
		pr: makePr({ isFork: true, headRef: "fork:feature" }),
		claims: [forkClaim, help],
		config: {
			repositories: {
				[REPO]: {
					secrets: { API_KEY: "top-secret-fork" },
					config: { START_CMD: "run-tests" },
				},
			},
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "fork-open",
		pr: f.pr,
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Neutral");
	const claims = f.store.listClaims(outcome!.runId!);
	const main = claims.find((claim) => claim.id === "main")!;
	const helper = claims.find((claim) => claim.id === "help")!;
	assert.equal(main.state, "Blocked");
	assert.match(main.reason ?? "", /API_KEY/);
	assert.match(main.reason ?? "", /fork pull requests receive no repository secrets/);
	assert.equal(helper.state, "Matches");
	const create = f.sandbox.creates[0]!;
	assert.equal(create.isFork, true);
	assert.equal("API_KEY" in create.env, false);
	assert.equal(create.env.START_CMD, "run-tests");
	assert.equal(JSON.stringify(create.env).includes("top-secret-fork"), false);
	assert.equal(outcome!.reportBody!.includes("top-secret-fork"), false);
	assert.match(outcome!.reportBody!, /API_KEY/);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
});

test("expired lease resumes durable state, keeps finished claim evidence, fences the stale worker, and retries once", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let helpStarted!: () => void;
	const helpRunning = new Promise<void>((resolve) => {
		helpStarted = resolve;
	});
	const f = await fixture(t, {
		claims: baselineClaims(),
		limits: { leaseMs: 20, hardCapMs: 5000 },
		handler: async (request, _input, sessionIndex) => {
			if (sessionIndex === 0 && request.claimId === "help" && request.role === "before") {
				helpStarted();
				await gate;
			}
			return defaultObservation(request);
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "lease-open",
		pr: makePr(),
	});
	const runA = f.service.runNext("worker-a");
	await helpRunning;
	const original = f.store.listRuns(REPO, 7)[0]!;
	assert.equal(original.status, "running");
	assert.equal(f.store.listClaims(original.id).find((claim) => claim.id === "main")!.state, "Matches");
	const callsBefore = f.sandbox.calls.length;
	await delay(30);
	const recovered = await f.service.recoverExpiredLeases(Date.now() + 1000);
	assert.equal(recovered.length, 1);
	const requeued = f.store.getRun(original.id)!;
	assert.equal(requeued.status, "queued");
	assert.equal(requeued.fence, 1);
	assert.equal(requeued.attempts, 1);

	const outcomeB = await f.service.runNext("worker-b");
	assert.equal(outcomeB?.verdict, "Passed");
	const runB = f.store.getRun(outcomeB!.runId!)!;
	assert.equal(runB.attempts, 2);
	const newCalls = f.sandbox.calls.slice(callsBefore);
	assert.deepEqual(
		newCalls.map((call) => `${call.request.claimId}:${call.request.role}`),
		["help:before", "help:after"],
		"the finished main claim stayed durable and was not re-executed",
	);
	assert.equal(f.sandbox.creates.length, 2, "retry uses a fresh sandbox");

	release();
	const stale = await runA;
	assert.equal(stale?.status, "stale");
	assert.equal(f.store.listRuns(REPO, 7).length, 1);
	assert.equal(f.github.commentsFor(REPO, 7).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1).length, 1);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "success");
	assert.ok(
		f.sandbox.sessions.every((session) => session.disposed),
		"every sandbox is disposed",
	);
});

test("a second lease expiry ends the run neutral with a stated reason, never a false pass", async (t) => {
	let started = 0;
	let firstStarted!: () => void;
	let secondStarted!: () => void;
	const first = new Promise<void>((resolve) => {
		firstStarted = resolve;
	});
	const second = new Promise<void>((resolve) => {
		secondStarted = resolve;
	});
	const f = await fixture(t, {
		limits: { leaseMs: 20, hardCapMs: 5000 },
		handler: () => {
			started++;
			if (started === 1) firstStarted();
			if (started === 2) secondStarted();
			return new Promise<SandboxObservation>(() => {});
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "twice-open",
		pr: makePr(),
	});
	const runA = f.service.runNext("worker-a");
	await first;
	await delay(30);
	await f.service.recoverExpiredLeases(Date.now() + 1000);
	const runB = f.service.runNext("worker-b");
	await second;
	await delay(30);
	const recovered = await f.service.recoverExpiredLeases(Date.now() + 1000);
	assert.equal(recovered.length, 1);
	const run = f.store.listRuns(REPO, 7)[0]!;
	assert.equal(run.status, "published");
	assert.equal(
		f.store.listClaims(run.id).every((claim) => claim.state === "Not run"),
		true,
	);
	assert.match(f.github.commentsFor(REPO, 7)[0]!.body, /worker lease expired twice/);
	assert.equal(f.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
	void runA.catch(() => undefined);
	void runB.catch(() => undefined);
});
