import { maskSecrets } from "./secrets.ts";
import type { ArtifactRef, Claim, Finding, Verdict } from "./types.ts";

export interface ReportInput {
	readonly repo: string;
	readonly number: number;
	readonly title: string;
	readonly headSha: string;
	readonly baseSha: string;
	readonly verdict: Verdict;
	readonly verdictReason: string;
	readonly claims: readonly Claim[];
	readonly findings: readonly Finding[];
	readonly botName: string;
	readonly endedReason?: string;
	readonly carriedFrom?: string;
	readonly secretValues: readonly string[];
}

export function reportMarker(repo: string, number: number): string {
	return `<!-- proof:report ${repo.toLowerCase()}#${number} -->`;
}

function code(value: string, language = ""): string {
	const safe = value.replace(/```/g, "'''");
	return `\`\`\`${language}\n${safe}\n\`\`\``;
}

function artifactLine(artifact: ArtifactRef): string {
	if (artifact.kind === "screenshot") return `![${artifact.name}](${artifact.url ?? "unavailable"})`;
	if (artifact.kind === "video") return `[Recording: ${artifact.name}](${artifact.url ?? "unavailable"})`;
	if (artifact.preview !== undefined && artifact.preview !== "") return code(artifact.preview);
	return `[${artifact.name}](${artifact.url ?? "unavailable"})`;
}

function observation(claim: Claim, which: "before" | "after"): string {
	const summary = which === "before" ? claim.before : claim.after;
	if (!summary) return "_no observation_";
	const parts: string[] = [];
	if (summary.exitCode !== undefined) parts.push(`Exit code: \`${summary.exitCode}\``);
	if (summary.output !== undefined && summary.output !== "") parts.push(code(summary.output));
	if (summary.state !== undefined) parts.push(code(JSON.stringify(summary.state, null, 2), "json"));
	for (const artifact of summary.artifacts) parts.push(artifactLine(artifact));
	return parts.length > 0 ? parts.join("\n") : "_no observation_";
}

function claimHeading(claim: Claim, headSha: string): string {
	const carried =
		claim.carriedForward && claim.observedAt !== undefined
			? ` _(evidence gathered on earlier commit \`${claim.observedAt}\`, not observed on \`${headSha}\`)_`
			: "";
	const reason = claim.reason ? ` — ${claim.reason}` : "";
	return `**${claim.text}** — \`${claim.state}\`${reason}${carried}`;
}

const problemOrder: readonly string[] = [
	"Differs",
	"Blocked",
	"Not run",
	"Pending",
	"Paused",
	"Matches",
	"Skipped",
	"Dismissed",
];

function tally(claims: readonly Claim[]): string {
	const counts = new Map<string, number>();
	for (const claim of claims) counts.set(claim.state, (counts.get(claim.state) ?? 0) + 1);
	return [...problemOrder]
		.filter((state) => (counts.get(state) ?? 0) > 0)
		.map((state) => `${counts.get(state)} ${state}`)
		.join(" · ");
}

export function renderReport(input: ReportInput): string {
	const { repo, number, title, headSha, baseSha, verdict, verdictReason, claims, findings, botName } = input;
	const main = claims.find((claim) => claim.role === "main");
	const supporting = [...claims.filter((claim) => claim.role !== "main")].sort((a, b) => {
		const ai = problemOrder.indexOf(a.state);
		const bi = problemOrder.indexOf(b.state);
		return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.id.localeCompare(b.id);
	});
	const issues = findings.filter((finding) => finding.grounded && finding.severity === "issue");
	const notes = findings.filter((finding) => finding.grounded && finding.severity === "note");
	const lines: string[] = [
		reportMarker(repo, number),
		`## Proof — ${verdict} for ${repo}#${number}`,
		"",
		`**${title}**`,
		"",
		`Verdict: **${verdict}** — ${verdictReason}`,
		"",
	];

	if (main) {
		lines.push("### Main claim", "", claimHeading(main, headSha), "");
		if (main.plan) lines.push(`Evidence plan: ${main.plan}`, "");
		lines.push("**Observed — before**", "", observation(main, "before"), "");
		lines.push("**Observed — after**", "", observation(main, "after"), "");
		lines.push(
			`**Inference (separate from observation):** \`${main.state}\`${main.reason ? ` — ${main.reason}` : ""}.`,
			"",
		);
	} else {
		lines.push("### Main claim", "", "_No main claim was published._", "");
	}

	lines.push("### Supporting claims", "", supporting.length > 0 ? tally(supporting) : "_none_", "");
	for (const claim of supporting) {
		lines.push(`- ${claimHeading(claim, headSha)} — ${claim.plan}${describeEvidence(claim)}`);
	}
	if (supporting.length > 0) lines.push("");

	const callouts: string[] = [];
	const differs = claims.filter((claim) => claim.state === "Differs");
	if (differs.length > 0) callouts.push(`- **Claim differs:** ${differs.map((claim) => claim.text).join("; ")}`);
	for (const issue of issues) callouts.push(`- **New issue found while testing:** ${issue.text}`);
	const blocked = claims.filter((claim) => claim.state === "Blocked");
	if (blocked.length > 0)
		callouts.push(
			`- **Blocked on missing secrets/config:** ${blocked.map((claim) => `${claim.id}: ${claim.reason ?? "blocked"}`).join("; ")}`,
		);
	if (input.endedReason) callouts.push(`- **Run ended:** ${input.endedReason}`);
	if (notes.length > 0) {
		lines.push("### Notes", "");
		for (const note of notes) lines.push(`- ${note.text}`);
		lines.push("");
	}
	lines.push("### Callouts", "", callouts.length > 0 ? callouts.join("\n") : "_none_", "");

	const stubbed = new Set<string>();
	const notRun = new Set<string>();
	for (const claim of claims) {
		for (const service of claim.scenario.stubbed ?? []) stubbed.add(service);
		for (const service of claim.scenario.notRun ?? []) notRun.add(service);
	}
	const carried = input.carriedFrom ? `; carried from \`${input.carriedFrom}\`` : "";
	lines.push(
		"---",
		`Evidence for commit \`${headSha}\` (base \`${baseSha}\`)${carried}. Posted by ${botName}. ` +
			`Services stubbed: ${stubbed.size > 0 ? [...stubbed].sort().join(", ") : "none"}; ` +
			`not run: ${notRun.size > 0 ? [...notRun].sort().join(", ") : "none"}.`,
	);
	const body = `${lines.join("\n")}\n`;
	return maskSecrets(body, input.secretValues);
}

function describeEvidence(claim: Claim): string {
	const observed = claim.observedAt ? ` — observed on \`${claim.observedAt}\`` : "";
	const before = claim.before?.output ? ` — before: ${short(claim.before.output)}` : "";
	const after = claim.after?.output ? ` — after: ${short(claim.after.output)}` : "";
	return `${observed}${before}${after}`;
}

function short(text: string): string {
	const first = text.replace(/\s+/g, " ").trim();
	const clipped = first.length > 140 ? `${first.slice(0, 137)}...` : first;
	return `\`${clipped.replace(/`/g, "'")}\``;
}
