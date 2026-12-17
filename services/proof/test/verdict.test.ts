import assert from "node:assert/strict";
import { test } from "node:test";
import { type Claim, computeVerdict, type Finding } from "../index.ts";

const HEAD = "a".repeat(40);
const OLD = "0".repeat(40);

function claim(overrides: Partial<Claim> = {}): Claim {
	return {
		id: "main",
		role: "main",
		text: "Main claim",
		evidence: "test",
		plan: "run tests",
		scenario: { expectsAfter: { contains: "ok" } },
		state: "Matches",
		observedAt: HEAD,
		carriedForward: false,
		before: { output: "old", artifacts: [] },
		after: { output: "ok", artifacts: [] },
		...overrides,
	};
}

function finding(overrides: Partial<Finding> = {}): Finding {
	return { id: "f1", severity: "issue", text: "broken", observedAt: HEAD, grounded: true, ...overrides };
}

test("verdict: main matched with clean evidence passes", () => {
	const result = computeVerdict({ headSha: HEAD, claims: [claim()], findings: [], concluded: true });
	assert.equal(result.state, "Passed");
	assert.equal(result.conclusion, "success");
});

test("verdict: differing claim fails, ungrounded issue does not", () => {
	const differs = computeVerdict({
		headSha: HEAD,
		claims: [claim({ state: "Differs" })],
		findings: [],
		concluded: true,
	});
	assert.equal(differs.state, "Failed");
	assert.equal(differs.conclusion, "failure");
	const note = computeVerdict({
		headSha: HEAD,
		claims: [claim()],
		findings: [finding({ severity: "note" })],
		concluded: true,
	});
	assert.equal(note.state, "Passed");
	const ungrounded = computeVerdict({
		headSha: HEAD,
		claims: [claim()],
		findings: [finding({ grounded: false })],
		concluded: true,
	});
	assert.equal(ungrounded.state, "Passed");
});

test("verdict: grounded issue fails even when the main claim matched", () => {
	const result = computeVerdict({
		headSha: HEAD,
		claims: [claim()],
		findings: [finding()],
		concluded: true,
	});
	assert.equal(result.state, "Failed");
});

test("verdict: blocked or not-run claims are neutral and never pass", () => {
	for (const state of ["Blocked", "Not run", "Pending", "Skipped"] as const) {
		const result = computeVerdict({
			headSha: HEAD,
			claims: [claim({ state, reason: "missing secret" })],
			findings: [],
			concluded: true,
		});
		assert.equal(result.state, "Neutral", state);
		assert.equal(result.conclusion, "neutral", state);
	}
});

test("verdict: paused leftovers do not block a pass, but a paused main does", () => {
	const supporting = claim({ id: "support", role: "supporting", state: "Paused" });
	assert.equal(
		computeVerdict({ headSha: HEAD, claims: [claim(), supporting], findings: [], concluded: true }).state,
		"Passed",
	);
	assert.equal(
		computeVerdict({ headSha: HEAD, claims: [claim({ state: "Paused" })], findings: [], concluded: true }).state,
		"Neutral",
	);
});

test("verdict: dismissal or report dismissal turns the check neutral", () => {
	assert.equal(
		computeVerdict({ headSha: HEAD, claims: [claim({ state: "Dismissed" })], findings: [], concluded: true }).state,
		"Neutral",
	);
	assert.equal(
		computeVerdict({ headSha: HEAD, claims: [claim()], findings: [], reportDismissed: true, concluded: true }).state,
		"Neutral",
	);
});

test("verdict: stopped, timed out or early-ended runs are neutral; observed failure is still failed", () => {
	assert.equal(
		computeVerdict({ headSha: HEAD, claims: [claim()], findings: [], endedReason: "timed out", concluded: false })
			.state,
		"Neutral",
	);
	assert.equal(
		computeVerdict({
			headSha: HEAD,
			claims: [claim(), claim({ id: "support", role: "supporting", state: "Differs" })],
			findings: [],
			endedReason: "new push",
			concluded: false,
		}).state,
		"Failed",
	);
});

test("verdict: carried-forward evidence passes only when explicitly marked carried", () => {
	const stale = claim({ observedAt: OLD, carriedForward: false });
	assert.equal(computeVerdict({ headSha: HEAD, claims: [stale], findings: [], concluded: true }).state, "Neutral");
	const carried = claim({ observedAt: OLD, carriedForward: true });
	const result = computeVerdict({ headSha: HEAD, claims: [carried], findings: [], concluded: true });
	assert.equal(result.state, "Passed");
	assert.match(result.reason, /carried forward/);
});

test("verdict: missing or multiple main claims and skips", () => {
	assert.equal(computeVerdict({ headSha: HEAD, claims: [], findings: [], concluded: true }).state, "Neutral");
	assert.equal(
		computeVerdict({
			headSha: HEAD,
			claims: [claim(), claim({ id: "other" })],
			findings: [],
			concluded: true,
		}).state,
		"Neutral",
	);
	const skipped = computeVerdict({
		headSha: HEAD,
		claims: [],
		findings: [],
		skipReason: "generated files only",
		concluded: false,
	});
	assert.equal(skipped.state, "Skipped");
	assert.equal(skipped.conclusion, "skipped");
});
