import type { CheckConclusion, Claim, Finding, Verdict } from "./types.ts";

export interface VerdictInput {
	readonly headSha: string;
	readonly claims: readonly Claim[];
	readonly findings: readonly Finding[];
	readonly reportDismissed?: boolean;
	/** Set when no run applies and the push was skipped by a rule. */
	readonly skipReason?: string;
	/** Set when the run ended before a natural conclusion (stopped, timed out, crashed or unplanned). */
	readonly endedReason?: string;
	/** True when the run published after completing its plan loop (even if some claims paused). */
	readonly concluded?: boolean;
}

export interface VerdictResult {
	readonly state: Verdict;
	readonly conclusion: CheckConclusion;
	readonly reason: string;
}

export function conclusionFor(state: Verdict): CheckConclusion {
	switch (state) {
		case "Passed":
			return "success";
		case "Failed":
			return "failure";
		case "Skipped":
			return "skipped";
		default:
			return "neutral";
	}
}

export function computeVerdict(input: VerdictInput): VerdictResult {
	const { headSha, claims, findings, reportDismissed, skipReason, endedReason, concluded } = input;
	if (skipReason !== undefined) return result("Skipped", `no run applies: ${skipReason}`);

	// A person's dismissal is durable and turns the check neutral until restored.
	const dismissed = claims.filter((claim) => claim.state === "Dismissed");
	if (reportDismissed || dismissed.length > 0) {
		return result(
			"Neutral",
			reportDismissed
				? "report dismissed by a person with write access"
				: `claim dismissed by a person with write access: ${dismissed.map((claim) => claim.id).join(", ")}`,
		);
	}

	const issues = findings.filter((finding) => finding.grounded && finding.severity === "issue");
	const differs = claims.filter((claim) => claim.state === "Differs");
	if (differs.length > 0) return result("Failed", `claim differs: ${differs.map((claim) => claim.id).join(", ")}`);
	if (issues.length > 0) return result("Failed", `issue found while testing: ${issues.length}`);

	if (endedReason !== undefined && !concluded) return result("Neutral", endedReason);
	if (endedReason !== undefined && concluded && claims.some((claim) => claim.state === "Pending")) {
		return result("Neutral", endedReason);
	}

	const mains = claims.filter((claim) => claim.role === "main");
	if (mains.length !== 1) return result("Neutral", "exactly one main claim was not observed");

	const main = mains[0]!;
	if (main.state !== "Matches") return result("Neutral", `main claim is ${main.state}`);
	if (main.observedAt === undefined) return result("Neutral", "main claim has no evidence on any commit");
	if (main.observedAt !== headSha && !main.carriedForward)
		return result("Neutral", `main claim evidence is for ${main.observedAt}, not ${headSha}`);

	const blocked = claims.filter((claim) => claim.state === "Blocked");
	if (blocked.length > 0) return result("Neutral", `blocked claim: ${blocked.map((claim) => claim.id).join(", ")}`);

	const notRun = claims.filter((claim) => claim.state === "Not run" || claim.state === "Pending");
	if (notRun.length > 0) return result("Neutral", `claim not run: ${notRun.map((claim) => claim.id).join(", ")}`);

	const skipped = claims.filter((claim) => claim.state === "Skipped");
	if (skipped.length > 0) return result("Neutral", `claim skipped: ${skipped.map((claim) => claim.id).join(", ")}`);

	const carried = main.carriedForward ? ` (carried forward from ${main.observedAt})` : "";
	return result("Passed", `main claim matched on ${headSha}${carried}`);
}

function result(state: Verdict, reason: string): VerdictResult {
	return { state, conclusion: conclusionFor(state), reason };
}
