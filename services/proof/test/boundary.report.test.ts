import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Claim, type Finding, readArtifact, renderReport, validatePlan } from "../index.ts";
import { assertMasked, baselineClaims, defaultObservation, fixture, makePr, REPO, SHA1 } from "./helpers.ts";

test("planner receives AGENTS instructions, repository rules and manual notes; its home is durable per PR", async (t) => {
	const f = await fixture(t, {
		pr: makePr({
			instructions: "Root AGENTS: run npm test. Nested web/AGENTS: use Playwright.",
			rules: { scenarioHints: "Always use headless Chromium", skip: ["no-change"] },
		}),
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "planner-context",
		pr: f.pr,
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	const input = f.seen.at(-1)!;
	assert.match(input.instructions ?? "", /Nested web\/AGENTS/);
	assert.equal(input.rules?.scenarioHints, "Always use headless Chromium");
	assert.deepEqual(input.rules?.skip, ["no-change"]);
	assert.equal(input.notes, undefined);
	const home = f.planner.planner.homeFor(REPO, 7);
	assert.ok(existsSync(join(home, "service", "data", "agent.sqlite")), "durable Mason agent home per PR");
	assert.equal(f.seen.at(-1)?.pr.headSha, SHA1);
});

test("validatePlan rejects missing main claims, duplicate ids, traversal artifacts and missing expectations", () => {
	assert.throws(() => validatePlan({ claims: [] }), /claims array/);
	assert.throws(
		() =>
			validatePlan({
				claims: [{ ...baselineClaims()[0]!, role: "supporting" }],
			}),
		/exactly one main claim/,
	);
	const main = baselineClaims()[0]!;
	assert.throws(() => validatePlan({ claims: [main, main] }), /Duplicate claim id/);
	assert.throws(
		() =>
			validatePlan({
				claims: [
					{
						...main,
						scenario: {
							expectsAfter: { contains: "new" },
							artifacts: [{ path: "../secret", kind: "text" }],
						},
					},
				],
			}),
		/invalid scenario artifact/,
	);
	assert.throws(
		() =>
			validatePlan({
				claims: [{ ...main, scenario: { affects: ["src/**"] } }],
			}),
		/needs an expectation/,
	);
	assert.throws(
		() =>
			validatePlan({
				claims: [{ ...main, requires: ["literal-secret"] }],
			}),
		/Invalid requirement/,
	);
});

test("artifact links are access controlled and never expose host paths", async (t) => {
	const f = await fixture(t);
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "artifact-open",
		pr: makePr(),
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Passed");
	const main = f.store.listClaims(outcome!.runId!).find((claim) => claim.id === "main")!;
	const artifact = main.after!.artifacts[0]!;
	assert.match(artifact.url ?? "", /^https:\/\/proof\.example\/artifacts\/a_[0-9a-f]+\?token=[0-9a-f]{64}$/);
	assert.equal(/\/home\/|\/tmp\/|\.sqlite/.test(artifact.url ?? ""), false);
	const token = new URL(artifact.url!).searchParams.get("token")!;
	const stored = readArtifact(f.store, f.config.artifactSigningKey, REPO, 7, artifact.id, token);
	assert.ok(stored?.bytes);
	assert.deepEqual(stored!.bytes, Uint8Array.from([1, 2, 3, 5]));
	assert.equal(readArtifact(f.store, f.config.artifactSigningKey, REPO, 7, artifact.id, "0".repeat(64)), undefined);
	assert.equal(readArtifact(f.store, f.config.artifactSigningKey, REPO, 8, artifact.id, token), undefined);
	assert.equal(readArtifact(f.store, "wrong-key", REPO, 7, artifact.id, token), undefined);
	assert.equal(f.sandbox.creates[0]!.env.GITHUB_TOKEN, undefined);
	assert.equal(
		f.sandbox.sessions.every((session) => session.disposed),
		true,
	);
});

test("verification drops ungrounded findings, keeps grounded issues, and never treats missing evidence as passed", async (t) => {
	const f = await fixture(t, {
		handler: (request) => {
			if (request.claimId === "main" && request.role === "after") {
				return {
					exitCode: 0,
					output: "new greeting",
					findings: [
						{
							severity: "issue",
							text: "Console TypeError observed",
							artifact: { kind: "text", name: "console.log", text: "TypeError: boom" },
						},
						{ severity: "issue", text: "Unverified rumor without evidence" },
						{
							severity: "note",
							text: "Minor visual note",
							artifact: { kind: "text", name: "note.txt", text: "spacing" },
						},
					],
				};
			}
			return defaultObservation(request);
		},
	});
	await f.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "findings-open",
		pr: makePr(),
	});
	const outcome = await f.service.runNext("worker-1");
	assert.equal(outcome?.verdict, "Failed");
	assert.match(outcome!.reportBody!, /New issue found while testing:\*\* Console TypeError observed/);
	assert.equal(outcome!.reportBody!.includes("Unverified rumor"), false, "ungrounded finding is dropped");
	assert.match(outcome!.reportBody!, /### Notes/);
	assert.match(outcome!.reportBody!, /Minor visual note/);
	const findings = f.store.listFindings(outcome!.runId!);
	const grounded = findings.filter((finding) => finding.grounded).map((finding) => finding.text);
	assert.deepEqual(grounded.sort(), ["Console TypeError observed", "Minor visual note"].sort());
	assert.equal(findings.find((finding) => finding.text.includes("Unverified"))?.grounded, false);

	const missing = await fixture(t, {
		handler: () => ({ output: "" }),
	});
	await missing.service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "missing-evidence",
		pr: missing.pr,
	});
	const missingOutcome = await missing.service.runNext("worker-1");
	assert.equal(missingOutcome?.verdict, "Neutral", "empty observations cannot pass or count as grounded Differs");
	const main = missing.store.listClaims(missingOutcome!.runId!).find((claim) => claim.id === "main")!;
	assert.equal(main.state, "Not run");
	assert.match(main.reason ?? "", /unverified/);
	assert.equal(missing.github.checksFor(REPO, SHA1)[0]!.conclusion, "neutral");
});

test("report puts the main claim first, tallies problems first, separates observation and inference, masks secrets and names the evidence commit", () => {
	const claims: Claim[] = [
		{
			id: "support",
			role: "supporting",
			text: "Supporting failed",
			evidence: "test",
			plan: "run helper",
			scenario: { expectsAfter: { contains: "ok" } },
			state: "Differs",
			observedAt: SHA1,
			carriedForward: false,
			reason: "after differed",
			before: { output: "before-support", artifacts: [] },
			after: { output: "after-support", artifacts: [] },
		},
		{
			id: "support-ok",
			role: "supporting",
			text: "Supporting matched",
			evidence: "test",
			plan: "run helper two",
			scenario: { expectsAfter: { contains: "ok" } },
			state: "Matches",
			observedAt: SHA1,
			carriedForward: false,
			reason: "matched",
			before: { output: "ok", artifacts: [] },
			after: { output: "ok", artifacts: [] },
		},
		{
			id: "main",
			role: "main",
			text: "Main claim",
			evidence: "cli",
			plan: "run cli",
			scenario: { expectsAfter: { contains: "ok" }, stubbed: ["smtp"], notRun: ["payments"] },
			state: "Matches",
			observedAt: SHA1,
			carriedForward: false,
			reason: "matched",
			before: { output: "old-password-hunter2", artifacts: [] },
			after: { output: "new-password-hunter2", artifacts: [] },
		},
	];
	const findings: Finding[] = [
		{ id: "note", severity: "note", text: "note text", grounded: true, observedAt: SHA1 },
		{ id: "issue", severity: "issue", text: "issue text", grounded: true, observedAt: SHA1 },
		{ id: "dropped", severity: "issue", text: "dropped text", grounded: false, observedAt: SHA1 },
	];
	const body = renderReport({
		repo: REPO,
		number: 7,
		title: "Secret title hunter2",
		headSha: SHA1,
		baseSha: "b".repeat(40),
		verdict: "Failed",
		verdictReason: "claim differs: support",
		claims,
		findings,
		botName: "proof",
		endedReason: "hard cap",
		secretValues: ["hunter2"],
	});
	assert.ok(body.indexOf("### Main claim") < body.indexOf("### Supporting claims"));
	assert.ok(
		body.indexOf("Supporting failed") < body.indexOf("Supporting matched"),
		"problems first in supporting list",
	);
	assert.match(body, /Observed — before/);
	assert.match(body, /Observed — after/);
	assert.match(body, /Inference \(separate from observation\)/);
	assert.match(body, /Claim differs:/);
	assert.match(body, /New issue found while testing:\*\* issue text/);
	assert.match(body, /### Notes[\s\S]*note text/);
	assert.equal(body.includes("dropped text"), false);
	assert.match(body, /Run ended:\*\* hard cap/);
	assert.match(body, /Evidence for commit `1111111111111111111111111111111111111111`/);
	assert.match(body, /Services stubbed: smtp; not run: payments/);
	assertMasked(body, ["hunter2"]);
	assert.match(body, /\[masked\]/);
});
