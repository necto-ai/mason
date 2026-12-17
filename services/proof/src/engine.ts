import { randomUUID } from "node:crypto";
import { ArtifactStore } from "./artifacts.ts";
import { type CheckRunInput, type GitHubApi, parseWebhook } from "./github.ts";
import type { PlanInput, Planner } from "./planner.ts";
import { renderReport, reportMarker } from "./report.ts";
import {
	allSecretValues,
	maskSecrets,
	missingRequirementText,
	repositoryConfig,
	resolveRequirements,
} from "./secrets.ts";
import type { OutboxRow, ProofStore, PrRow } from "./store.ts";
import type {
	Claim,
	ClaimDraft,
	ClaimState,
	CommentWebhookEvent,
	Finding,
	IncomingEvent,
	ObservationMatcher,
	ObservationSummary,
	ProofConfig,
	PullRequestData,
	PullRequestFile,
	ReactionWebhookEvent,
	RepositoryConfig,
	RunRecord,
	SandboxCreateInput,
	SandboxFactory,
	SandboxObservation,
	SandboxSession,
	Verdict,
} from "./types.ts";
import { computeVerdict, type VerdictResult } from "./verdict.ts";

export interface ProofLimits {
	readonly claimCutoffMs: number;
	readonly hardCapMs: number;
	readonly leaseMs: number;
	readonly sandboxTimeoutMs: number;
}

export const DEFAULT_LIMITS: ProofLimits = {
	claimCutoffMs: 10 * 60_000,
	hardCapMs: 60 * 60_000,
	leaseMs: 30_000,
	sandboxTimeoutMs: 5 * 60_000,
};

export interface ProofClock {
	now(): number;
}

export interface SourceProviderInput {
	readonly pr: PullRequestData;
	readonly baseSha: string;
	readonly headSha: string;
}

export interface ProofEngineOptions {
	readonly store: ProofStore;
	readonly config: ProofConfig;
	readonly github: GitHubApi;
	readonly planner: Planner;
	readonly sandbox: SandboxFactory;
	readonly source?: (input: SourceProviderInput) => Promise<Uint8Array | undefined>;
	readonly clock?: ProofClock;
	readonly limits?: Partial<ProofLimits>;
	readonly log?: (message: string) => void;
}

export interface HandleResult {
	readonly accepted: boolean;
	readonly reason: string;
	readonly runId?: string;
	readonly skipReason?: string;
	readonly pending?: boolean;
}

export interface RunOutcome {
	readonly runId: string;
	readonly status: RunRecord["status"] | "stale";
	readonly verdict?: Verdict;
	readonly conclusion?: VerdictResult["conclusion"];
	readonly reportBody?: string;
}

class StaleRunError extends Error {
	constructor() {
		super("Run lease was fenced by a newer worker");
	}
}

class SandboxAbortError extends Error {
	readonly cause: "hard-timeout" | "claim-timeout" | "aborted";
	constructor(cause: "hard-timeout" | "claim-timeout" | "aborted") {
		super(cause);
		this.cause = cause;
	}
}

function clip(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function maskUnknown(value: unknown, secrets: readonly string[]): unknown {
	if (value === undefined) return undefined;
	const text = JSON.stringify(value);
	if (text === undefined) return undefined;
	const masked = maskSecrets(text, secrets);
	try {
		return JSON.parse(masked);
	} catch {
		return masked;
	}
}

function globRegex(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i]!;
		if (char === "*") {
			if (pattern[i + 1] === "*") {
				i++;
				if (pattern[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else out += ".*";
			} else out += "[^/]*";
		} else if (char === "?") out += "[^/]";
		else out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`${out}$`);
}

function matchesPath(pattern: string, path: string): boolean {
	const normalized = pattern.replace(/^\.\//, "");
	if (globRegex(normalized).test(path)) return true;
	if (!normalized.includes("/")) return path.split("/").some((segment) => globRegex(normalized).test(segment));
	return false;
}

function changedPaths(pr: PullRequestData, push: boolean): string[] {
	const files = push ? (pr.pushFiles ?? pr.files) : pr.files;
	return files.map((file) => file.path);
}

function pushAffectsClaim(claim: Claim, paths: readonly string[], sameHead: boolean): boolean {
	if (sameHead) return false;
	const affects = claim.scenario.affects ?? [];
	if (affects.length === 0) return true;
	return paths.some((path) => affects.some((pattern) => matchesPath(pattern, path)));
}

function claimUnchanged(prior: Claim, draft: ClaimDraft): boolean {
	return (
		prior.text === draft.text &&
		prior.plan === draft.plan &&
		prior.evidence === draft.evidence &&
		JSON.stringify(prior.requires ?? []) === JSON.stringify(draft.requires ?? []) &&
		JSON.stringify(prior.scenario) === JSON.stringify(draft.scenario)
	);
}

function isGenerated(file: PullRequestFile): boolean {
	return (
		file.generated === true ||
		/(^|\/)(dist|build|generated|vendor)\//i.test(file.path) ||
		/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(file.path) ||
		/\.(min\.(js|css)|snap)$/i.test(file.path)
	);
}

function isDocs(file: PullRequestFile): boolean {
	return (
		file.docsOnly === true ||
		/(^|\/)(docs?|documentation)\//i.test(file.path) ||
		/(^|\/)(README|CHANGELOG|LICENSE)(\.|$)/i.test(file.path) ||
		/\.(md|mdx|txt|rst)$/i.test(file.path)
	);
}

function isTest(file: PullRequestFile): boolean {
	return (
		file.testOnly === true ||
		/(^|\/)(__tests__|tests?|spec)\//i.test(file.path) ||
		/\.(test|spec)\.[cm]?[jt]sx?$/i.test(file.path)
	);
}

function matcherDeclared(matcher: ObservationMatcher | undefined): boolean {
	return (
		matcher !== undefined &&
		(matcher.equals !== undefined ||
			matcher.contains !== undefined ||
			matcher.notContains !== undefined ||
			matcher.stateEquals !== undefined ||
			matcher.differsFromBefore === true)
	);
}

function observationOutput(summary: ObservationSummary): string {
	return summary.output ?? "";
}

function matcherMatches(
	observation: ObservationSummary,
	matcher: ObservationMatcher,
	before: ObservationSummary,
	after: ObservationSummary,
): boolean {
	const output = observationOutput(observation);
	if (matcher.equals !== undefined && output.trim() !== matcher.equals.trim()) return false;
	if (matcher.contains !== undefined && !output.includes(matcher.contains)) return false;
	if (matcher.notContains !== undefined && output.includes(matcher.notContains)) return false;
	if (matcher.stateEquals !== undefined && JSON.stringify(observation.state) !== JSON.stringify(matcher.stateEquals))
		return false;
	if (matcher.differsFromBefore === true && observationOutput(before) === observationOutput(after)) return false;
	return true;
}

function evaluateScenario(
	claim: ClaimDraft,
	before: ObservationSummary,
	after: ObservationSummary,
): { readonly state: ClaimState; readonly reason: string } {
	const scenario = claim.scenario;
	if (!matcherDeclared(scenario.expectsBefore) && !matcherDeclared(scenario.expectsAfter))
		return { state: "Not run", reason: "scenario declared no observable expectation" };
	if (scenario.expectsAfter && !matcherMatches(after, scenario.expectsAfter, before, after))
		return { state: "Differs", reason: "after observation did not match the claim" };
	if (scenario.expectsBefore && !matcherMatches(before, scenario.expectsBefore, before, after))
		return { state: "Differs", reason: "before observation did not match the expected baseline" };
	return { state: "Matches", reason: "before and after observations matched the claim" };
}

function effectiveClaims(
	claims: readonly Claim[],
	dismissals: readonly { target: string; reason?: string; actor: string }[],
): Claim[] {
	const byTarget = new Map(dismissals.map((dismissal) => [dismissal.target, dismissal]));
	return claims.map((claim) => {
		const dismissal = byTarget.get(`claim:${claim.id}`);
		if (!dismissal) return claim;
		return {
			...claim,
			state: "Dismissed" as const,
			reason: dismissal.reason ? `dismissed: ${dismissal.reason}` : `dismissed by ${dismissal.actor}`,
		};
	});
}

function effectiveFindings(findings: readonly Finding[], dismissals: readonly { target: string }[]): Finding[] {
	const dismissed = new Set(dismissals.map((dismissal) => dismissal.target));
	return findings.filter((finding) => !dismissed.has(`finding:${finding.id}`));
}

function claimSort(a: Claim, b: Claim): number {
	return (a.role === "main" ? 0 : 1) - (b.role === "main" ? 0 : 1);
}

export class ProofService {
	readonly #store: ProofStore;
	readonly #config: ProofConfig;
	readonly #github: GitHubApi;
	readonly #planner: Planner;
	readonly #sandbox: SandboxFactory;
	readonly #source?: ProofEngineOptions["source"];
	readonly #clock: ProofClock;
	readonly #limits: ProofLimits;
	readonly #log: (message: string) => void;

	constructor(options: ProofEngineOptions) {
		this.#store = options.store;
		this.#config = options.config;
		this.#github = options.github;
		this.#planner = options.planner;
		this.#sandbox = options.sandbox;
		this.#source = options.source;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#limits = {
			claimCutoffMs: options.limits?.claimCutoffMs ?? DEFAULT_LIMITS.claimCutoffMs,
			hardCapMs: options.limits?.hardCapMs ?? DEFAULT_LIMITS.hardCapMs,
			leaseMs: options.limits?.leaseMs ?? DEFAULT_LIMITS.leaseMs,
			sandboxTimeoutMs: options.limits?.sandboxTimeoutMs ?? DEFAULT_LIMITS.sandboxTimeoutMs,
		};
		this.#log = options.log ?? (() => {});
	}

	get store(): ProofStore {
		return this.#store;
	}

	now(): number {
		return this.#clock.now();
	}

	async handleEvent(event: IncomingEvent): Promise<HandleResult> {
		if (event.kind === "pull_request") {
			if (event.action === "closed" || event.action === "edited")
				return { accepted: false, reason: "event action does not trigger a run" };
			if (!["opened", "reopened", "ready_for_review", "synchronize"].includes(event.action))
				return { accepted: false, reason: "event action does not trigger a run" };
			const pr = await this.#resolvePr(event.pr);
			return this.#enqueue(pr, {
				triggerId: event.triggerId,
				triggerKind: "automatic",
				now: this.#clock.now(),
				push: event.action === "synchronize",
			});
		}
		if (event.kind === "comment") return this.#handleComment(event);
		return this.#handleReaction(event);
	}

	async handleRawWebhook(
		headers: {
			readonly "x-github-event": string;
			readonly "x-hub-signature-256"?: string;
			readonly "x-github-delivery"?: string;
		},
		raw: string,
		secret?: string,
	): Promise<HandleResult> {
		const event = parseWebhook(headers, raw, secret);
		if (!event) return { accepted: false, reason: "unsupported webhook event" };
		return this.handleEvent(event);
	}

	async #resolvePr(pr: PullRequestData): Promise<PullRequestData> {
		try {
			const fetched = await this.#github.getPullRequest(pr.repo, pr.number);
			return {
				...fetched,
				headSha: pr.headSha || fetched.headSha,
				baseSha: pr.baseSha || fetched.baseSha,
				...(pr.pushFiles && { pushFiles: pr.pushFiles }),
				...(pr.pushCommits && { pushCommits: pr.pushCommits }),
			};
		} catch (error) {
			if (pr.diff !== "" || pr.files.length > 0 || pr.commits.length > 0) return pr;
			throw error;
		}
	}

	async #handleComment(event: CommentWebhookEvent): Promise<HandleResult> {
		const permission = await this.#github.getPermission(event.repo, event.actor);
		if (!["admin", "maintain", "write"].includes(permission))
			return { accepted: false, reason: "comment author lacks repository write access" };
		if (this.#store.hasTrigger(event.triggerId)) return { accepted: false, reason: "duplicate trigger" };
		const bot = this.#config.botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const body = event.body.trim();
		const prove = new RegExp(`^@${bot}\\s+prove(?:\\s+it)?(?:\\s+([\\s\\S]+))?$`, "i").exec(body);
		if (prove) {
			const pr = event.pr
				? await this.#resolvePr(event.pr)
				: await this.#github.getPullRequest(event.repo, event.number);
			return this.#enqueue(pr, {
				triggerId: event.triggerId,
				triggerKind: "explicit",
				notes: prove[1]?.trim() || undefined,
				now: this.#clock.now(),
				push: false,
			});
		}
		const command = new RegExp(
			`^@${bot}\\s+(dismiss|restore)\\s+(report|claim\\s+([a-z0-9][a-z0-9._-]{0,63}))(?:\\s+([\\s\\S]+))?$`,
			"i",
		).exec(body);
		if (command) {
			const verb = command[1]!.toLowerCase() as "dismiss" | "restore";
			const target = command[3] ? `claim:${command[3].toLowerCase()}` : "report";
			return this.#mutateDismissal({
				event,
				verb,
				target,
				reason: command[4]?.trim() || undefined,
			});
		}
		return { accepted: false, reason: "comment is not a proof command" };
	}

	async #handleReaction(event: ReactionWebhookEvent): Promise<HandleResult> {
		if (event.action !== undefined && event.action !== "created")
			return { accepted: false, reason: "reaction event is not a new reaction" };
		if (this.#store.hasTrigger(event.triggerId)) return { accepted: false, reason: "duplicate trigger" };
		const pr = this.#store.getPr(event.repo.toLowerCase(), event.number);
		if (!pr?.commentId || pr.commentId !== event.commentId)
			return { accepted: false, reason: "reaction is not on the proof report comment" };
		if (event.reaction !== "-1" && event.reaction !== "+1")
			return { accepted: false, reason: "reaction does not change dismissal" };
		const permission = await this.#github.getPermission(event.repo, event.actor);
		if (!["admin", "maintain", "write"].includes(permission))
			return { accepted: false, reason: "reaction author lacks repository write access" };
		return this.#mutateDismissal({
			event: {
				kind: "comment",
				triggerId: event.triggerId,
				repo: event.repo,
				number: event.number,
				commentId: event.commentId,
				body: "",
				actor: event.actor,
			},
			verb: event.reaction === "-1" ? "dismiss" : "restore",
			target: "report",
			reason: event.reaction === "-1" ? "reaction:-1" : undefined,
		});
	}

	async #mutateDismissal(input: {
		event: CommentWebhookEvent;
		verb: "dismiss" | "restore";
		target: string;
		reason?: string;
	}): Promise<HandleResult> {
		const { event, verb, target, reason } = input;
		const now = this.#clock.now();
		const repo = event.repo.toLowerCase();
		let result: HandleResult = { accepted: false, reason: "duplicate trigger" };
		this.#store.transaction(() => {
			if (!this.#store.recordTrigger(event.triggerId, repo, event.number, undefined, now)) return;
			if (verb === "dismiss") {
				this.#store.setDismissal({
					repo,
					number: event.number,
					target,
					reason,
					actor: event.actor,
					at: now,
				});
			} else {
				this.#store.removeDismissal(repo, event.number, target);
			}
			const latest = this.#store.latestPublished(repo, event.number);
			if (latest) this.#recomputePublished(latest, now);
			result = { accepted: true, reason: verb, ...(latest && { runId: latest.id }) };
		});
		if (result.accepted) await this.flushOutbox();
		return result;
	}

	#classifySkip(
		pr: PullRequestData,
		rules: RepositoryConfig["rules"],
		actionPush: boolean,
		now: number,
	): string | undefined {
		if (rules?.alwaysRun && rules.alwaysRun.length > 0) return undefined;
		const allowed = (key: string) => rules?.skip === undefined || rules.skip.includes(key);
		const previous = this.#store.latestPublished(pr.repo, pr.number);
		const files = actionPush ? (pr.pushFiles ?? pr.files) : pr.files;
		const commits = actionPush ? (pr.pushCommits ?? pr.commits) : pr.commits;
		void now;
		if (files.length === 0 && commits.length === 0 && allowed("no-change")) return "no change";
		if (files.length > 0 && files.every(isGenerated) && allowed("generated")) return "generated files only";
		if (files.length > 0 && files.every((file) => file.formattingOnly === true) && allowed("formatting"))
			return "reformat only";
		const messages = commits.map((commit) => commit.message.trim());
		if (messages.length > 0 && messages.every((message) => /^rebase\b/i.test(message)) && allowed("rebase"))
			return "rebase only";
		if (
			messages.length > 0 &&
			messages.every((message) => /^(reformat|format|lint|prettier)\b/i.test(message)) &&
			allowed("formatting")
		)
			return "reformat only";
		const previousPassed = previous?.checkConclusion === "success";
		if (
			previousPassed &&
			files.length > 0 &&
			files.every((file) => isDocs(file) || isTest(file)) &&
			allowed("tests-docs")
		) {
			const previousClaims = this.#store.listClaims(previous!.id);
			const related = previousClaims.some((claim) => {
				const affects = claim.scenario.affects ?? [];
				if (affects.length === 0) return true;
				return affects.some((pattern) => files.some((file) => matchesPath(pattern, file.path)));
			});
			if (!related) return "tests/docs only after a passed run";
		}
		return undefined;
	}

	#emptyPrRow(repo: string, number: number, now: number): PrRow {
		return {
			repo,
			number,
			updatedAt: now,
			pendingExplicit: false,
		};
	}

	#newRun(input: {
		repo: string;
		number: number;
		head: string;
		base: string;
		status: RunRecord["status"];
		triggerKind: RunRecord["triggerKind"];
		triggerId: string;
		explicit: boolean;
		notes?: string;
		now: number;
		pr?: PullRequestData;
		stoppedReason?: string;
		revision?: number;
	}): RunRecord {
		return {
			id: `run-${randomUUID()}`,
			repo: input.repo,
			number: input.number,
			headSha: input.head,
			baseSha: input.base,
			status: input.status,
			triggerKind: input.triggerKind,
			triggerId: input.triggerId,
			explicit: input.explicit,
			notes: input.notes,
			createdAt: input.now,
			fence: 0,
			revision: input.revision ?? 0,
			attempts: 0,
			...(input.status === "skipped" && { endedAt: input.now, stoppedReason: input.stoppedReason }),
			...(input.pr && { pr: input.pr }),
		};
	}

	async #enqueue(
		pr: PullRequestData,
		options: { triggerId: string; triggerKind: "automatic" | "explicit"; notes?: string; now: number; push: boolean },
	): Promise<HandleResult> {
		const { triggerId, triggerKind, notes, now, push } = options;
		if (this.#store.hasTrigger(triggerId)) return { accepted: false, reason: "duplicate trigger" };
		const repo = pr.repo.toLowerCase();
		let effectivePr = pr;
		if (push && triggerKind === "automatic" && pr.pushFiles === undefined && this.#github.compareFiles) {
			const previous = this.#store.latestPublished(repo, pr.number);
			if (previous && previous.headSha !== pr.headSha) {
				try {
					const files = await this.#github.compareFiles(repo, previous.headSha, pr.headSha);
					effectivePr = { ...pr, pushFiles: files };
				} catch {
					// fall back to the full PR file list if compare is unavailable
				}
			}
		}
		pr = effectivePr;
		let result: HandleResult = { accepted: false, reason: "not enqueued" };
		this.#store.transaction(() => {
			const existingPr = this.#store.getPr(repo, pr.number) ?? this.#emptyPrRow(repo, pr.number, now);
			const active = this.#store.activeRun(repo, pr.number);
			const configuredRules = repositoryConfig(this.#config, repo).rules;
			const rules: RepositoryConfig["rules"] | undefined = {
				...(pr.rules ?? {}),
				...(configuredRules ?? {}),
			};
			const skipReason =
				triggerKind === "automatic" ? this.#classifySkip({ ...pr, repo }, rules, push, now) : undefined;
			if (skipReason !== undefined) {
				result = this.#enqueueSkip({ pr: { ...pr, repo }, existingPr, active, skipReason, triggerId, now });
				return;
			}
			if (active) {
				if (active.headSha === pr.headSha) {
					if (triggerKind === "explicit") {
						const merged = [active.notes, notes].filter((item) => item && item.trim() !== "").join("\n");
						this.#store.updateRun(active.id, { notes: merged || undefined });
						this.#store.recordTrigger(triggerId, repo, pr.number, active.id, now);
						this.#store.upsertPr({
							...existingPr,
							repo,
							number: pr.number,
							headSha: pr.headSha,
							baseSha: pr.baseSha,
							updatedAt: now,
						});
						result = {
							accepted: true,
							reason: "explicit request on the active head; notes recorded on the active run",
							runId: active.id,
						};
					} else {
						this.#store.recordTrigger(triggerId, repo, pr.number, active.id, now);
						this.#store.upsertPr({
							...existingPr,
							repo,
							number: pr.number,
							headSha: pr.headSha,
							baseSha: pr.baseSha,
							updatedAt: now,
						});
						result = { accepted: false, reason: "same head already active", runId: active.id };
					}
					return;
				}
				if (active.status === "queued") {
					this.#store.updateRun(active.id, {
						status: "superseded",
						endedAt: now,
						stoppedReason: "superseded by newer head",
					});
				} else {
					this.#store.recordTrigger(triggerId, repo, pr.number, active.id, now);
					this.#store.upsertPr({
						...existingPr,
						repo,
						number: pr.number,
						headSha: pr.headSha,
						baseSha: pr.baseSha,
						pendingSha: pr.headSha,
						pendingBaseSha: pr.baseSha,
						pendingTriggerId: triggerId,
						pendingNotes: notes,
						pendingExplicit: triggerKind === "explicit",
						updatedAt: now,
					});
					result = {
						accepted: true,
						reason: "push recorded as newest pending head",
						runId: active.id,
						pending: true,
					};
					return;
				}
			}
			const sameHead = this.#store
				.listRuns(repo, pr.number)
				.filter(
					(run) =>
						run.headSha === pr.headSha &&
						(run.status === "queued" || run.status === "running" || run.status === "published"),
				)
				.at(-1);
			if (sameHead && triggerKind === "automatic") {
				this.#store.recordTrigger(triggerId, repo, pr.number, sameHead.id, now);
				this.#store.upsertPr({
					...existingPr,
					repo,
					number: pr.number,
					headSha: pr.headSha,
					baseSha: pr.baseSha,
					updatedAt: now,
				});
				result = { accepted: false, reason: "same head already queued, running or published", runId: sameHead.id };
				return;
			}
			const run = this.#newRun({
				repo,
				number: pr.number,
				head: pr.headSha,
				base: pr.baseSha,
				status: "queued",
				triggerKind,
				triggerId,
				explicit: triggerKind === "explicit",
				notes,
				now,
				pr: { ...pr, repo },
			});
			this.#store.insertRun(run);
			this.#store.recordTrigger(triggerId, repo, pr.number, run.id, now);
			this.#store.upsertPr({
				...existingPr,
				repo,
				number: pr.number,
				headSha: pr.headSha,
				baseSha: pr.baseSha,
				pendingSha: undefined,
				pendingBaseSha: undefined,
				pendingTriggerId: undefined,
				pendingNotes: undefined,
				pendingExplicit: false,
				updatedAt: now,
			});
			result = { accepted: true, reason: "queued", runId: run.id };
		});
		await this.flushOutbox();
		return result;
	}

	#enqueueSkip(input: {
		pr: PullRequestData;
		existingPr: PrRow;
		active: RunRecord | undefined;
		skipReason: string;
		triggerId: string;
		now: number;
	}): HandleResult {
		const { pr, existingPr, active, skipReason, triggerId, now } = input;
		const repo = pr.repo.toLowerCase();
		if (active?.status === "queued")
			this.#store.updateRun(active.id, {
				status: "superseded",
				endedAt: now,
				stoppedReason: "superseded by skipped push",
			});
		const previous = this.#store.latestPublished(repo, pr.number);
		const skipRun = {
			...this.#newRun({
				repo,
				number: pr.number,
				head: pr.headSha,
				base: pr.baseSha,
				status: "skipped",
				triggerKind: "automatic",
				triggerId,
				explicit: false,
				now,
				pr,
				stoppedReason: skipReason,
				revision: 1,
			}),
			checkSha: pr.headSha,
			checkConclusion: "skipped" as const,
		};
		const verdict: VerdictResult = {
			state: "Skipped",
			conclusion: "skipped",
			reason: `no run applies: ${skipReason}`,
		};
		const body = renderReport({
			repo,
			number: pr.number,
			title: pr.title,
			headSha: pr.headSha,
			baseSha: pr.baseSha,
			verdict: verdict.state,
			verdictReason: verdict.reason,
			claims: [],
			findings: [],
			botName: this.#config.botName,
			endedReason: skipReason,
			secretValues: allSecretValues(this.#config, repo),
		});
		this.#store.insertRun({ ...skipRun, ...(!previous && { reportBody: body }) });
		this.#store.recordTrigger(triggerId, repo, pr.number, skipRun.id, now);
		this.#store.recordSkip(triggerId, repo, pr.number, pr.headSha, skipReason, now);
		this.#store.upsertPr({
			...existingPr,
			repo,
			number: pr.number,
			headSha: pr.headSha,
			baseSha: pr.baseSha,
			pendingSha: undefined,
			pendingBaseSha: undefined,
			pendingTriggerId: undefined,
			pendingNotes: undefined,
			pendingExplicit: false,
			updatedAt: now,
		});
		this.#enqueueOutbox(skipRun.id, skipRun.revision, body, verdict, previous !== undefined);
		return {
			accepted: true,
			reason: "skipped",
			runId: skipRun.id,
			skipReason,
		};
	}

	#existingCheckId(repo: string, number: number, sha: string): string | undefined {
		return this.#store.listRuns(repo, number).find((run) => run.checkSha === sha && run.checkId !== undefined)
			?.checkId;
	}

	#enqueueOutbox(runId: string, revision: number, body: string, verdict: VerdictResult, skipComment: boolean): void {
		const run = this.#store.getRun(runId);
		if (!run) return;
		const repo = run.repo;
		const repoSlug = `${repo}#${run.number}`;
		if (!skipComment) {
			this.#store.enqueueOutbox(
				`comment:${repoSlug}:${runId}:${revision}`,
				"comment",
				runId,
				JSON.stringify({
					repo,
					number: run.number,
					runId,
					marker: reportMarker(repo, run.number),
					body,
				}),
			);
		}
		const checkId = run.checkId ?? this.#existingCheckId(repo, run.number, run.headSha);
		const input: CheckRunInput = {
			title: `Proof — ${verdict.state}`,
			summary: maskSecrets(
				clip(`${verdict.reason}\n${body.slice(0, 3000)}`, 8000),
				allSecretValues(this.#config, repo),
			),
			conclusion: verdict.conclusion,
			externalId: `proof:${repo.toLowerCase()}#${run.number}:${run.headSha}`,
		};
		this.#store.enqueueOutbox(
			`check:${repoSlug}:${run.headSha}:${runId}:${revision}`,
			"check",
			runId,
			JSON.stringify({
				repo,
				number: run.number,
				sha: run.headSha,
				runId,
				externalId: input.externalId,
				checkId,
				input,
			}),
		);
	}

	#queuePendingAfterPublish(pr: PrRow, publishedHead: string, fallbackBase: string, now: number): PrRow {
		const next: PrRow = {
			...pr,
			pendingSha: undefined,
			pendingBaseSha: undefined,
			pendingTriggerId: undefined,
			pendingNotes: undefined,
			pendingExplicit: false,
		};
		if (pr.pendingSha && pr.pendingSha !== publishedHead && pr.pendingSha === pr.headSha) {
			const pendingRun = this.#newRun({
				repo: pr.repo,
				number: pr.number,
				head: pr.pendingSha,
				base: pr.pendingBaseSha ?? fallbackBase,
				status: "queued",
				triggerKind: pr.pendingExplicit ? "explicit" : "automatic",
				triggerId: pr.pendingTriggerId ?? `pending:${pr.repo}#${pr.number}:${pr.pendingSha}`,
				explicit: pr.pendingExplicit === true,
				notes: pr.pendingNotes,
				now,
			});
			this.#store.insertRun(pendingRun);
			if (this.#store.hasTrigger(pendingRun.triggerId))
				this.#store.updateTriggerRun(pendingRun.triggerId, pendingRun.id);
			else this.#store.recordTrigger(pendingRun.triggerId, pr.repo, pr.number, pendingRun.id, now);
		}
		return next;
	}

	#recomputePublished(run: RunRecord, now: number): void {
		const dismissals = this.#store.listDismissals(run.repo, run.number);
		const storedClaims = this.#store.listClaims(run.id);
		const storedFindings = this.#store.listFindings(run.id);
		const claims = effectiveClaims(storedClaims, dismissals);
		const findings = effectiveFindings(storedFindings, dismissals);
		const reportDismissed = dismissals.some((dismissal) => dismissal.target === "report");
		const endedReason = run.stoppedReason;
		const verdict = computeVerdict({
			headSha: run.headSha,
			claims,
			findings,
			reportDismissed,
			endedReason,
			concluded: endedReason === undefined,
		});
		const body = renderReport({
			repo: run.repo,
			number: run.number,
			title: run.pr?.title ?? `${run.repo}#${run.number}`,
			headSha: run.headSha,
			baseSha: run.baseSha,
			verdict: verdict.state,
			verdictReason: verdict.reason,
			claims,
			findings,
			botName: this.#config.botName,
			endedReason,
			secretValues: allSecretValues(this.#config, run.repo),
		});
		const revision = run.revision + 1;
		this.#store.updateRun(run.id, {
			reportBody: body,
			checkConclusion: verdict.conclusion,
			checkSha: run.headSha,
			revision,
		});
		const pr = this.#store.getPr(run.repo, run.number);
		if (pr) {
			const passSha =
				verdict.state === "Passed" && pr.headSha === run.headSha
					? run.headSha
					: pr.passSha === run.headSha && verdict.state !== "Passed"
						? undefined
						: pr.passSha;
			this.#store.upsertPr({ ...pr, repo: pr.repo, number: pr.number, passSha, updatedAt: now });
		}
		this.#enqueueOutbox(run.id, revision, body, verdict, false);
	}

	async recoverExpiredLeases(now = this.#clock.now()): Promise<RunRecord[]> {
		const recovered: RunRecord[] = [];
		const expired = this.#store
			.runningRuns()
			.filter((run) => run.leaseExpires !== undefined && run.leaseExpires <= now);
		for (const run of expired) {
			if (run.attempts >= 2) {
				this.#store.transaction(() => {
					const fresh = this.#store.getRun(run.id);
					if (!fresh || fresh.status !== "running" || fresh.fence !== run.fence) return;
					const claims = this.#store
						.listClaims(run.id)
						.map((claim) =>
							claim.state === "Pending"
								? { ...claim, state: "Not run" as const, reason: "worker lease expired twice" }
								: claim,
						);
					this.#store.replaceClaims(run.id, claims);
					this.#store.updateRun(run.id, {
						status: "ended",
						endedAt: now,
						leaseOwner: undefined,
						leaseExpires: undefined,
						stoppedReason: "worker lease expired twice; repeated environment failure",
						fence: run.fence + 1,
					});
					this.#publishEnded(run.id, now, "worker lease expired twice; repeated environment failure", false);
					recovered.push({ ...run, status: "ended" });
				});
			} else {
				this.#store.transaction(() => {
					const fresh = this.#store.getRun(run.id);
					if (!fresh || fresh.status !== "running" || fresh.fence !== run.fence) return;
					this.#store.updateRun(run.id, {
						status: "queued",
						leaseOwner: undefined,
						leaseExpires: undefined,
						stoppedReason: "previous worker lease expired; retrying once",
						fence: run.fence + 1,
					});
					recovered.push({ ...run, status: "queued" });
				});
			}
		}
		await this.flushOutbox();
		return recovered;
	}

	#publishEnded(runId: string, now: number, reason: string, concluded: boolean): void {
		const run = this.#store.getRun(runId);
		if (!run || run.status === "published" || run.status === "skipped") return;
		const dismissals = this.#store.listDismissals(run.repo, run.number);
		const claims = effectiveClaims(this.#store.listClaims(run.id), dismissals);
		const findings = effectiveFindings(this.#store.listFindings(run.id), dismissals);
		const verdict = computeVerdict({
			headSha: run.headSha,
			claims,
			findings,
			reportDismissed: dismissals.some((dismissal) => dismissal.target === "report"),
			endedReason: reason,
			concluded,
		});
		const body = renderReport({
			repo: run.repo,
			number: run.number,
			title: run.pr?.title ?? `${run.repo}#${run.number}`,
			headSha: run.headSha,
			baseSha: run.baseSha,
			verdict: verdict.state,
			verdictReason: verdict.reason,
			claims,
			findings,
			botName: this.#config.botName,
			endedReason: reason,
			secretValues: allSecretValues(this.#config, run.repo),
		});
		const revision = run.revision + 1;
		const checkId = run.checkId ?? this.#existingCheckId(run.repo, run.number, run.headSha);
		this.#store.updateRun(run.id, {
			status: "published",
			endedAt: now,
			reportBody: body,
			checkConclusion: verdict.conclusion,
			checkSha: run.headSha,
			revision,
			stoppedReason: reason,
			...(checkId && { checkId }),
		});
		const existingPr = this.#store.getPr(run.repo, run.number) ?? this.#emptyPrRow(run.repo, run.number, now);
		const passSha =
			verdict.state === "Passed" && existingPr.headSha === run.headSha ? run.headSha : existingPr.passSha;
		const queuedPr = this.#queuePendingAfterPublish(existingPr, run.headSha, run.baseSha, now);
		this.#store.upsertPr({
			...queuedPr,
			repo: run.repo,
			number: run.number,
			passSha,
			latestRunId: run.id,
			updatedAt: now,
		});
		this.#enqueueOutbox(run.id, revision, body, verdict, false);
	}

	#outboxFlush?: Promise<void>;

	flushOutbox(): Promise<void> {
		if (this.#outboxFlush) return this.#outboxFlush;
		const running = this.#flushOutboxLoop().finally(() => {
			if (this.#outboxFlush === running) this.#outboxFlush = undefined;
		});
		this.#outboxFlush = running;
		return running;
	}

	async #flushOutboxLoop(): Promise<void> {
		while (true) {
			const rows = this.#store.pendingOutbox();
			if (rows.length === 0) return;
			let sent = 0;
			for (const row of rows) {
				this.#store.markOutboxSending(row.id);
				try {
					await this.#sendOutbox(row);
					this.#store.markOutboxDone(row.id);
					sent++;
				} catch (error) {
					this.#store.markOutboxPending(row.id);
					this.#log(
						`proof: outbox ${row.id} (${row.kind}) failed: ${error instanceof Error ? error.message : String(error)}`,
					);
					return;
				}
			}
			if (sent === 0) return;
		}
	}

	async #sendOutbox(row: OutboxRow): Promise<void> {
		const payload = JSON.parse(row.payload) as Record<string, any>;
		if (row.kind === "comment") {
			const repo = String(payload.repo);
			const number = Number(payload.number);
			const body = String(payload.body);
			const marker = String(payload.marker);
			const pr = this.#store.getPr(repo, number);
			let commentId = pr?.commentId;
			if (!commentId) commentId = await this.#github.findCommentByMarker(repo, number, marker);
			if (commentId) await this.#github.updateComment(repo, commentId, body);
			else commentId = await this.#github.createComment(repo, number, body);
			this.#store.transaction(() => {
				const current = this.#store.getPr(repo, number) ?? this.#emptyPrRow(repo, number, this.#clock.now());
				this.#store.upsertPr({
					...current,
					repo,
					number,
					commentId,
					updatedAt: this.#clock.now(),
				});
				this.#store.markOutboxDone(row.id);
			});
			return;
		}
		const repo = String(payload.repo);
		const sha = String(payload.sha);
		const runId = String(payload.runId);
		const externalId = String(payload.externalId);
		const input = payload.input as CheckRunInput;
		const run = this.#store.getRun(runId);
		let checkId = (payload.checkId as string | undefined) ?? run?.checkId;
		if (!checkId) checkId = await this.#github.findCheckRunByExternalId(repo, sha, externalId);
		if (checkId) await this.#github.updateCheckRun(repo, checkId, input);
		else checkId = await this.#github.createCheckRun(repo, sha, input);
		this.#store.transaction(() => {
			this.#store.updateRun(runId, {
				checkId,
				checkSha: sha,
				checkConclusion: input.conclusion,
			});
			this.#store.markOutboxDone(row.id);
		});
	}

	async runNext(workerId: string, now = this.#clock.now()): Promise<RunOutcome | undefined> {
		await this.recoverExpiredLeases(now);
		await this.flushOutbox();
		const queued = this.#store.nextQueuedRun();
		if (!queued) return undefined;
		const priorRunning = this.#store
			.runningRuns()
			.find((run) => run.repo === queued.repo && run.number === queued.number);
		if (priorRunning) return undefined;
		let claimed: RunRecord | undefined;
		this.#store.transaction(() => {
			const fresh = this.#store.getRun(queued.id);
			if (!fresh || fresh.status !== "queued") return;
			const leaseExpires = now + this.#limits.leaseMs;
			this.#store.updateRun(fresh.id, {
				status: "running",
				leaseOwner: workerId,
				leaseExpires,
				startedAt: fresh.startedAt ?? now,
				attempts: fresh.attempts + 1,
			});
			claimed = {
				...fresh,
				status: "running",
				leaseOwner: workerId,
				leaseExpires,
				startedAt: fresh.startedAt ?? now,
				attempts: fresh.attempts + 1,
			};
		});
		if (!claimed) return undefined;
		return this.#execute(claimed, workerId);
	}

	#assertFence(runId: string, fence: number): void {
		const fresh = this.#store.getRun(runId);
		if (!fresh || fresh.status !== "running" || fresh.fence !== fence) throw new StaleRunError();
	}

	async #execute(run: RunRecord, workerId: string): Promise<RunOutcome> {
		const fence = run.fence;
		const hardAbort = new AbortController();
		let hardTimedOut = false;
		let endedReason: string | undefined;
		let concluded = false;
		let sandboxSession: SandboxSession | undefined;
		const startedAt = run.startedAt ?? this.#clock.now();
		const hardRemaining = Math.max(0, startedAt + this.#limits.hardCapMs - this.#clock.now());
		const hardTimer = setTimeout(() => {
			hardTimedOut = true;
			hardAbort.abort();
		}, hardRemaining);
		hardTimer.unref?.();
		const heartbeatMs = Math.max(1000, Math.floor(this.#limits.leaseMs / 3));
		const heartbeat = setInterval(() => {
			const fresh = this.#store.getRun(run.id);
			if (!fresh || fresh.status !== "running" || fresh.fence !== fence || fresh.leaseOwner !== workerId) {
				clearInterval(heartbeat);
				return;
			}
			this.#store.updateRun(run.id, { leaseExpires: this.#clock.now() + this.#limits.leaseMs });
		}, heartbeatMs);
		heartbeat.unref?.();
		let pr = run.pr;
		try {
			if (!pr) {
				try {
					pr = await this.#github.getPullRequest(run.repo, run.number);
					this.#store.transaction(() => {
						this.#assertFence(run.id, fence);
						this.#store.updateRun(run.id, { pr });
					});
				} catch (error) {
					endedReason = `could not read pull request: ${error instanceof Error ? error.message : String(error)}`;
					return await this.#finishAfterLoop(run, fence, { endedReason, concluded: false });
				}
			}
			if (!pr) throw new Error("Pull request data unavailable");
			const repo = run.repo;
			const repoSlug = `${repo}#${run.number}`;
			const repoConfig = repositoryConfig(this.#config, repo);
			const rules: RepositoryConfig["rules"] | undefined = {
				...(pr.rules ?? {}),
				...(repoConfig.rules ?? {}),
			};
			const persistedClaims = this.#store.listClaims(run.id);
			let claims: Claim[];
			if (persistedClaims.length > 0) {
				// A retry after a lease expiry resumes the durable claim records already observed.
				claims = persistedClaims;
			} else {
				const previous = this.#store.latestPublished(repo, run.number);
				const previousClaims = previous ? this.#store.listClaims(previous.id) : [];
				const previousById = new Map(previousClaims.map((claim) => [claim.id, claim]));
				let drafts: ClaimDraft[];
				try {
					const planInput: PlanInput = {
						pr,
						notes: this.#store.getRun(run.id)?.notes ?? run.notes,
						priorClaims: previousClaims,
						rules,
						instructions: pr.instructions,
					};
					drafts = await this.#planner.plan(planInput);
				} catch (error) {
					endedReason = `planning failed: ${maskSecrets(error instanceof Error ? error.message : String(error), allSecretValues(this.#config, repo))}`;
					return await this.#finishAfterLoop(run, fence, { endedReason, concluded: false });
				}
				let paths = changedPaths(pr, pr.headSha !== previous?.headSha);
				if (
					pr.pushFiles === undefined &&
					previous &&
					previous.headSha !== pr.headSha &&
					this.#github.compareFiles
				) {
					try {
						const delta = await this.#github.compareFiles(repo, previous.headSha, pr.headSha);
						paths = delta.map((file) => file.path);
					} catch {
						// use the full file list from the PR snapshot
					}
				}
				const sameHead = previous?.headSha === run.headSha;
				claims = drafts.map((draft) => {
					const priorClaim = previousById.get(draft.id);
					if (
						priorClaim &&
						claimUnchanged(priorClaim, draft) &&
						priorClaim.state === "Matches" &&
						priorClaim.observedAt
					) {
						const affected = pushAffectsClaim(priorClaim, paths, sameHead);
						if (!affected) {
							return {
								...draft,
								state: "Matches",
								observedAt: priorClaim.observedAt,
								carriedForward: priorClaim.observedAt !== run.headSha,
								reason: priorClaim.reason,
								...(priorClaim.before && { before: priorClaim.before }),
								...(priorClaim.after && { after: priorClaim.after }),
							};
						}
					}
					return { ...draft, state: "Pending", carriedForward: false };
				});
				this.#store.transaction(() => {
					this.#assertFence(run.id, fence);
					this.#store.replaceClaims(run.id, claims);
					this.#store.replaceFindings(run.id, []);
				});
			}
			const claimsById = new Map(claims.map((claim) => [claim.id, claim]));
			const allClaims = () => [...claimsById.values()];
			const ordered = [...claims].sort(claimSort);
			const secretValues = allSecretValues(this.#config, repo);
			const sandboxEnv: Record<string, string> = {};
			for (const claim of claims) {
				if (claim.state !== "Pending") continue;
				const requirement = resolveRequirements(repoConfig, claim.requires ?? [], pr.isFork);
				if (missingRequirementText(requirement, pr.isFork) === undefined)
					Object.assign(sandboxEnv, requirement.env);
			}
			let sourceBundle: Uint8Array | undefined;
			if (this.#source) {
				const sourceInput: SourceProviderInput = { pr, baseSha: run.baseSha, headSha: run.headSha };
				sourceBundle = await this.#source(sourceInput);
			}
			for (const orderedClaim of ordered) {
				const claim = claimsById.get(orderedClaim.id)!;
				if (claim.state !== "Pending") continue;
				if (hardTimedOut || hardAbort.signal.aborted) {
					endedReason = "hard time limit (60 minutes)";
					this.#markRemaining(allClaims(), "Not run", endedReason);
					break;
				}
				const now = this.#clock.now();
				if (now >= startedAt + this.#limits.claimCutoffMs) {
					this.#markRemaining(allClaims(), "Paused", "claim cutoff (10 minutes) reached; finished evidence kept");
					concluded = true;
					break;
				}
				const currentPr = this.#store.getPr(repo, run.number);
				if (currentPr?.pendingSha && currentPr.pendingSha !== run.headSha) {
					endedReason = "new push arrived during the run";
					this.#markRemaining(allClaims(), "Not run", "superseded by a newer head");
					concluded = false;
					break;
				}
				const requirement = resolveRequirements(repoConfig, claim.requires ?? [], pr.isFork);
				const missing = missingRequirementText(requirement, pr.isFork);
				if (missing !== undefined) {
					const blocked: Claim = {
						...claim,
						state: "Blocked",
						reason: maskSecrets(missing, secretValues),
						carriedForward: false,
					};
					claimsById.set(claim.id, blocked);
					this.#saveClaim(run.id, fence, blocked);
					continue;
				}
				if (!sandboxSession) {
					try {
						const createInput: SandboxCreateInput = {
							runId: run.id,
							repo,
							number: run.number,
							baseSha: run.baseSha,
							headSha: run.headSha,
							isFork: pr.isFork,
							env: sandboxEnv,
							source: {
								baseSha: run.baseSha,
								headSha: run.headSha,
								...(sourceBundle && { bundle: sourceBundle }),
							},
						};
						sandboxSession = await this.#sandbox.create(createInput);
					} catch (error) {
						endedReason = "sandbox unavailable";
						this.#log(
							`proof: sandbox could not start for ${repoSlug}: ${maskSecrets(error instanceof Error ? error.message : String(error), secretValues)}`,
						);
						this.#markRemaining(allClaims(), "Blocked", "sandbox unavailable");
						concluded = false;
						break;
					}
				}
				const timeoutMs = claim.scenario.timeoutMs ?? this.#limits.sandboxTimeoutMs;
				let beforeObs: SandboxObservation;
				let afterObs: SandboxObservation;
				try {
					beforeObs = await this.#runSandboxClaim(
						sandboxSession,
						claim,
						"before",
						run.baseSha,
						requirement.env,
						hardAbort.signal,
						timeoutMs,
					);
					afterObs = await this.#runSandboxClaim(
						sandboxSession,
						claim,
						"after",
						run.headSha,
						requirement.env,
						hardAbort.signal,
						timeoutMs,
					);
				} catch (error) {
					const cause = error instanceof SandboxAbortError ? error.cause : undefined;
					if (hardAbort.signal.aborted || cause === "hard-timeout" || hardTimedOut) {
						endedReason = "hard time limit (60 minutes)";
						const timedOutClaim: Claim = {
							...claim,
							state: "Not run",
							reason: endedReason,
							carriedForward: false,
						};
						claimsById.set(claim.id, timedOutClaim);
						this.#saveClaim(run.id, fence, timedOutClaim);
						this.#markRemaining(allClaims(), "Not run", endedReason);
						break;
					}
					const blocked: Claim = {
						...claim,
						state: "Blocked",
						reason: cause === "claim-timeout" ? "sandbox timed out" : "sandbox execution failed",
						carriedForward: false,
					};
					claimsById.set(claim.id, blocked);
					this.#saveClaim(run.id, fence, blocked);
					continue;
				}
				const nowAfter = this.#clock.now();
				const artifactStore = new ArtifactStore({
					store: this.#store,
					baseUrl: this.#config.artifactBaseUrl,
					key: this.#config.artifactSigningKey,
					repo,
					number: run.number,
					runId: run.id,
					secretValues,
				});
				const before = this.#summarizeObservation(beforeObs, artifactStore, secretValues, nowAfter);
				const after = this.#summarizeObservation(afterObs, artifactStore, secretValues, nowAfter);
				const evaluated = evaluateScenario(claim, before, after);
				const updated: Claim = {
					...claim,
					state: evaluated.state,
					observedAt: run.headSha,
					carriedForward: false,
					reason: evaluated.reason,
					before,
					after,
				};
				claimsById.set(claim.id, updated);
				this.#saveClaim(run.id, fence, updated, afterObs, artifactStore, secretValues, nowAfter);
				const main = allClaims().find((claim) => claim.role === "main");
				if (main && (main.state === "Matches" || main.state === "Differs")) {
					this.#publishInProgress(run, fence, nowAfter);
					await this.flushOutbox();
				}
			}
			if (sandboxSession) {
				const session = sandboxSession;
				sandboxSession = undefined;
				await session.dispose().catch(() => undefined);
			}
			if (endedReason === undefined && !allClaims().some((claim) => claim.state === "Pending")) concluded = true;
			if (allClaims().some((claim) => claim.state === "Pending")) {
				this.#markRemaining(allClaims(), "Not run", endedReason ?? "run ended before claim started");
				if (endedReason === undefined) endedReason = "run ended before all claims started";
			}
			const finalClaims = allClaims();
			this.#store.transaction(() => {
				this.#assertFence(run.id, fence);
				this.#store.replaceClaims(run.id, finalClaims);
			});
			return await this.#finishAfterLoop(run, fence, { endedReason, concluded });
		} catch (error) {
			if (error instanceof StaleRunError) return { runId: run.id, status: "stale" as const };
			const reason = `run failed: ${maskSecrets(error instanceof Error ? error.message : String(error), allSecretValues(this.#config, run.repo))}`;
			try {
				return await this.#finishAfterLoop(run, fence, { endedReason: reason, concluded: false });
			} catch (finishError) {
				if (finishError instanceof StaleRunError) return { runId: run.id, status: "stale" as const };
				throw finishError;
			}
		} finally {
			clearTimeout(hardTimer);
			clearInterval(heartbeat);
			if (sandboxSession) await sandboxSession.dispose().catch(() => undefined);
		}
	}

	#markRemaining(claims: readonly Claim[], state: ClaimState, reason: string): void {
		for (const claim of claims) {
			if (claim.state === "Pending") {
				const updated: Claim = { ...claim, state, reason };
				Object.assign(claim, updated);
			}
		}
	}

	#saveClaim(
		runId: string,
		fence: number,
		claim: Claim,
		observation?: SandboxObservation,
		artifactStore?: ArtifactStore,
		secretValues?: readonly string[],
		now?: number,
	): void {
		this.#store.transaction(() => {
			this.#assertFence(runId, fence);
			this.#store.putClaim(runId, claim);
			if (observation && artifactStore && secretValues && now !== undefined) {
				const findings = observation.findings ?? [];
				for (let index = 0; index < findings.length; index++) {
					const raw = findings[index]!;
					let artifactId: string | undefined;
					if (raw.artifact) artifactId = artifactStore.put(raw.artifact, now).id;
					const finding: Finding = {
						id: `${claim.id}.finding.${index}`,
						severity: raw.severity,
						text: maskSecrets(raw.text, secretValues),
						...(artifactId && { artifactId }),
						observedAt: claim.observedAt,
						grounded: artifactId !== undefined,
					};
					this.#store.putFinding(runId, finding);
				}
			}
		});
	}

	#summarizeObservation(
		observation: SandboxObservation,
		artifactStore: ArtifactStore,
		secretValues: readonly string[],
		now: number,
	): ObservationSummary {
		const artifacts = (observation.artifacts ?? []).map((artifact) => artifactStore.put(artifact, now));
		return {
			...(observation.exitCode !== undefined && { exitCode: observation.exitCode }),
			...(observation.output !== undefined && {
				output: clip(maskSecrets(observation.output, secretValues), 8000),
			}),
			...(observation.state !== undefined && { state: maskUnknown(observation.state, secretValues) }),
			artifacts,
		};
	}

	async #runSandboxClaim(
		session: SandboxSession,
		claim: ClaimDraft,
		role: "before" | "after",
		commit: string,
		env: Readonly<Record<string, string>>,
		hardSignal: AbortSignal,
		timeoutMs: number,
	): Promise<SandboxObservation> {
		if (hardSignal.aborted) throw new SandboxAbortError("hard-timeout");
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), timeoutMs);
		timer.unref?.();
		const signal = AbortSignal.any([hardSignal, timeout.signal]);
		let onAbort: (() => void) | undefined;
		const abortPromise = new Promise<never>((_resolve, reject) => {
			onAbort = () => {
				if (hardSignal.aborted) reject(new SandboxAbortError("hard-timeout"));
				else if (timeout.signal.aborted) reject(new SandboxAbortError("claim-timeout"));
				else reject(new SandboxAbortError("aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([
				session.run({
					claimId: claim.id,
					role,
					commit,
					scenario: claim.scenario,
					env,
					signal,
				}),
				abortPromise,
			]);
		} finally {
			clearTimeout(timer);
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	#verifyClaims(runId: string, repo: string, number: number, headSha: string): void {
		const claims = this.#store.listClaims(runId);
		const findings = this.#store.listFindings(runId);
		const artifactExists = (id: string) => {
			const artifact = this.#store.getArtifact(id);
			return (
				artifact !== undefined && artifact.repo.toLowerCase() === repo.toLowerCase() && artifact.number === number
			);
		};
		const verifiedClaims = claims.map((claim): Claim => {
			let next = claim;
			if (next.state === "Pending")
				next = { ...next, state: "Not run", reason: next.reason ?? "run ended before claim started" };
			if (next.state === "Matches" || next.state === "Differs") {
				const observedAt = next.observedAt;
				const commitOk =
					observedAt !== undefined &&
					(next.state === "Matches" ? observedAt === headSha || next.carriedForward : observedAt === headSha);
				if (!commitOk)
					return {
						...next,
						state: "Not run",
						reason: "unverified: evidence is not for the stated commit",
					};
				if (!next.before || !next.after)
					return { ...next, state: "Not run", reason: "unverified: missing before or after observation" };
				const hasEvidence = (summary: ObservationSummary) =>
					(summary.output !== undefined && summary.output.trim() !== "") ||
					summary.exitCode !== undefined ||
					summary.state !== undefined ||
					summary.artifacts.length > 0;
				if (!hasEvidence(next.before) || !hasEvidence(next.after))
					return { ...next, state: "Not run", reason: "unverified: no artifact or command output" };
				const refs = [...next.before.artifacts, ...next.after.artifacts];
				if (!refs.every((artifact) => artifactExists(artifact.id)))
					return { ...next, state: "Not run", reason: "unverified: artifact is missing on the host" };
				if (next.carriedForward && observedAt === headSha) next = { ...next, carriedForward: false };
				if (next.state === "Differs" && next.carriedForward) next = { ...next, carriedForward: false };
			}
			return next;
		});
		const verifiedFindings = findings.map((finding): Finding => {
			const grounded =
				finding.grounded &&
				finding.observedAt === headSha &&
				finding.artifactId !== undefined &&
				artifactExists(finding.artifactId);
			return { ...finding, grounded };
		});
		this.#store.replaceClaims(runId, verifiedClaims);
		this.#store.replaceFindings(runId, verifiedFindings);
	}

	#publishInProgress(run: RunRecord, fence: number, _now: number): void {
		this.#store.transaction(() => {
			this.#assertFence(run.id, fence);
			const fresh = this.#store.getRun(run.id)!;
			const dismissals = this.#store.listDismissals(fresh.repo, fresh.number);
			const claims = effectiveClaims(this.#store.listClaims(run.id), dismissals);
			const main = claims.find((claim) => claim.role === "main");
			if (!main || (main.state !== "Matches" && main.state !== "Differs")) return;
			const findings = effectiveFindings(this.#store.listFindings(run.id), dismissals);
			const reportDismissed = dismissals.some((dismissal) => dismissal.target === "report");
			const verdict = computeVerdict({
				headSha: fresh.headSha,
				claims,
				findings,
				reportDismissed,
				endedReason: "run in progress",
				concluded: false,
			});
			const body = renderReport({
				repo: fresh.repo,
				number: fresh.number,
				title: fresh.pr?.title ?? `${fresh.repo}#${fresh.number}`,
				headSha: fresh.headSha,
				baseSha: fresh.baseSha,
				verdict: verdict.state,
				verdictReason: verdict.reason,
				claims,
				findings,
				botName: this.#config.botName,
				secretValues: allSecretValues(this.#config, fresh.repo),
			});
			const revision = fresh.revision + 1;
			this.#store.updateRun(fresh.id, {
				reportBody: body,
				checkConclusion: verdict.conclusion,
				checkSha: fresh.headSha,
				revision,
			});
			this.#enqueueOutbox(fresh.id, revision, body, verdict, false);
		});
	}

	async #finishAfterLoop(
		run: RunRecord,
		fence: number,
		options: { endedReason?: string; concluded: boolean },
	): Promise<RunOutcome> {
		const now = this.#clock.now();
		let outcome:
			| {
					verdict: VerdictResult;
					body: string;
					revision: number;
			  }
			| undefined;
		this.#store.transaction(() => {
			this.#assertFence(run.id, fence);
			const fresh = this.#store.getRun(run.id)!;
			this.#verifyClaims(run.id, fresh.repo, fresh.number, fresh.headSha);
			const dismissals = this.#store.listDismissals(fresh.repo, fresh.number);
			const claims = effectiveClaims(this.#store.listClaims(run.id), dismissals);
			const findings = effectiveFindings(this.#store.listFindings(run.id), dismissals);
			const reportDismissed = dismissals.some((dismissal) => dismissal.target === "report");
			const verdict = computeVerdict({
				headSha: fresh.headSha,
				claims,
				findings,
				reportDismissed,
				endedReason: options.endedReason,
				concluded: options.concluded,
			});
			const body = renderReport({
				repo: fresh.repo,
				number: fresh.number,
				title: fresh.pr?.title ?? `${fresh.repo}#${fresh.number}`,
				headSha: fresh.headSha,
				baseSha: fresh.baseSha,
				verdict: verdict.state,
				verdictReason: verdict.reason,
				claims,
				findings,
				botName: this.#config.botName,
				endedReason: options.endedReason,
				secretValues: allSecretValues(this.#config, fresh.repo),
			});
			const revision = fresh.revision + 1;
			const checkId = fresh.checkId ?? this.#existingCheckId(fresh.repo, fresh.number, fresh.headSha);
			this.#store.updateRun(fresh.id, {
				status: "published",
				endedAt: now,
				reportBody: body,
				checkConclusion: verdict.conclusion,
				checkSha: fresh.headSha,
				revision,
				...(options.endedReason && { stoppedReason: options.endedReason }),
				...(checkId && { checkId }),
			});
			const pr = this.#store.getPr(fresh.repo, fresh.number) ?? this.#emptyPrRow(fresh.repo, fresh.number, now);
			const passSha =
				verdict.state === "Passed" && pr.headSha === fresh.headSha
					? fresh.headSha
					: pr.passSha === fresh.headSha && verdict.state !== "Passed"
						? undefined
						: pr.passSha;
			const queuedPr = this.#queuePendingAfterPublish(pr, fresh.headSha, fresh.baseSha, now);
			this.#store.upsertPr({
				...queuedPr,
				repo: fresh.repo,
				number: fresh.number,
				passSha,
				latestRunId: fresh.id,
				updatedAt: now,
			});
			this.#enqueueOutbox(fresh.id, revision, body, verdict, false);
			outcome = { verdict, body, revision };
		});
		await this.flushOutbox();
		return {
			runId: run.id,
			status: "published",
			...(outcome && {
				verdict: outcome.verdict.state,
				conclusion: outcome.verdict.conclusion,
				reportBody: outcome.body,
			}),
		};
	}
}
