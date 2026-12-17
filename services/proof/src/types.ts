export type ClaimState = "Matches" | "Differs" | "Blocked" | "Not run" | "Paused" | "Skipped" | "Dismissed";
export type ClaimStatus = ClaimState | "Pending";
export type ClaimRole = "main" | "supporting";
export type EvidenceKind = "ui" | "cli" | "api" | "library" | "test" | "code";
export type Verdict = "Passed" | "Failed" | "Neutral" | "Skipped";
export type CheckConclusion = "success" | "failure" | "neutral" | "skipped";
export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export interface ObservationMatcher {
	readonly equals?: string;
	readonly contains?: string;
	readonly notContains?: string;
	readonly stateEquals?: unknown;
	readonly differsFromBefore?: boolean;
}

export interface Scenario {
	/** Stable, deterministic description of what the harness runs. */
	readonly description?: string;
	/** Paths this claim depends on; a push touching none of them can carry the evidence forward. */
	readonly affects?: readonly string[];
	readonly expectsBefore?: ObservationMatcher;
	readonly expectsAfter?: ObservationMatcher;
	readonly timeoutMs?: number;
	/** Services that are stubbed by this scenario, named in the report footer. */
	readonly stubbed?: readonly string[];
	/** Services intentionally not run for this claim, named in the footer. */
	readonly notRun?: readonly string[];
	/** Whether UI evidence needs a variant beyond the default. */
	readonly variant?: string;
	/** Shell scenario run in the sandbox workspace at the base and head commits. */
	readonly command?: string;
	/** Files produced by the scenario and copied back to host artifact storage. */
	readonly artifacts?: readonly ScenarioArtifact[];
}

export interface ScenarioArtifact {
	/** Path relative to the sandbox checkout; absolute paths and traversal are refused. */
	readonly path: string;
	readonly kind: "screenshot" | "video" | "text" | "command";
	readonly name?: string;
}

export interface ClaimDraft {
	readonly id: string;
	readonly role: ClaimRole;
	readonly text: string;
	readonly evidence: EvidenceKind;
	readonly plan: string;
	/** Required secret or config names, written `secret:NAME` or `config:NAME`. */
	readonly requires?: readonly string[];
	readonly scenario: Scenario;
}

export interface ArtifactRef {
	readonly id: string;
	readonly kind: "screenshot" | "video" | "text" | "command";
	readonly mime: string;
	readonly name: string;
	readonly sha256: string;
	readonly bytes: number;
	/** Host-served, access-controlled link; never a host filesystem path. */
	readonly url?: string;
	/** Short text preview retained for report evidence and verification. */
	readonly preview?: string;
}

export interface ObservationSummary {
	readonly exitCode?: number;
	readonly output?: string;
	readonly state?: unknown;
	readonly artifacts: readonly ArtifactRef[];
}

export interface Claim extends ClaimDraft {
	readonly state: ClaimStatus;
	readonly observedAt?: string;
	readonly carriedForward: boolean;
	readonly reason?: string;
	readonly before?: ObservationSummary;
	readonly after?: ObservationSummary;
}

export interface Finding {
	readonly id: string;
	readonly severity: "issue" | "note";
	readonly text: string;
	readonly artifactId?: string;
	readonly observedAt?: string;
	/** Set by the verification pass. */
	readonly grounded: boolean;
}

export interface SandboxArtifact {
	readonly kind: "screenshot" | "video" | "text" | "command";
	readonly name: string;
	readonly mime?: string;
	readonly bytes?: Uint8Array;
	readonly text?: string;
}

export interface SandboxFinding {
	readonly text: string;
	readonly severity: "issue" | "note";
	readonly artifact?: SandboxArtifact;
}

export interface SandboxObservation {
	readonly exitCode?: number;
	readonly output?: string;
	readonly state?: unknown;
	readonly artifacts?: readonly SandboxArtifact[];
	readonly findings?: readonly SandboxFinding[];
}

export interface SandboxRunRequest {
	readonly claimId: string;
	readonly role: "before" | "after";
	readonly commit: string;
	readonly scenario: Scenario;
	readonly env: Readonly<Record<string, string>>;
	readonly signal: AbortSignal;
}

export interface SandboxCreateInput {
	readonly runId: string;
	readonly repo: string;
	readonly number: number;
	readonly baseSha: string;
	readonly headSha: string;
	readonly isFork: boolean;
	/** Explicitly configured, non-secret test environment plus allowed secret values for same-repo PRs. */
	readonly env: Readonly<Record<string, string>>;
	readonly source: {
		readonly baseSha: string;
		readonly headSha: string;
		/** Bare repository bundle or archive seeded into the fresh sandbox. */
		readonly bundle?: Uint8Array;
	};
}

export interface SandboxSession {
	readonly id: string;
	run(request: SandboxRunRequest): Promise<SandboxObservation>;
	dispose(): Promise<void>;
}

export interface SandboxFactory {
	create(input: SandboxCreateInput): Promise<SandboxSession>;
}

export interface PullRequestFile {
	readonly path: string;
	readonly generated?: boolean;
	readonly formattingOnly?: boolean;
	readonly docsOnly?: boolean;
	readonly testOnly?: boolean;
}

export interface CommitInfo {
	readonly sha: string;
	readonly message: string;
}

export interface PullRequestData {
	readonly repo: string;
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly diff: string;
	readonly baseSha: string;
	readonly headSha: string;
	readonly headRef: string;
	readonly isFork: boolean;
	readonly author?: string;
	readonly commits: readonly CommitInfo[];
	readonly files: readonly PullRequestFile[];
	readonly reviews?: readonly string[];
	readonly comments?: readonly string[];
	readonly instructions?: string;
	/** Optional repository Proof rules read from the repository at the PR head. */
	readonly rules?: RepositoryConfig["rules"];
	/** Files changed by this push (delta), when the event carries it; defaults to files. */
	readonly pushFiles?: readonly PullRequestFile[];
	/** Commits added by this push (delta), when known; defaults to commits. */
	readonly pushCommits?: readonly CommitInfo[];
}

export interface PullRequestWebhookEvent {
	readonly kind: "pull_request";
	readonly action: "opened" | "reopened" | "ready_for_review" | "synchronize" | "closed" | "edited";
	readonly triggerId: string;
	readonly deliveryId?: string;
	readonly pr: PullRequestData;
}

export interface CommentWebhookEvent {
	readonly kind: "comment";
	readonly triggerId: string;
	readonly repo: string;
	readonly number: number;
	readonly commentId: string;
	readonly body: string;
	readonly actor: string;
	readonly pr?: PullRequestData;
}

export interface ReactionWebhookEvent {
	readonly kind: "reaction";
	readonly action?: string;
	readonly triggerId: string;
	readonly repo: string;
	readonly number: number;
	readonly commentId: string;
	readonly reaction: string;
	readonly actor: string;
}

export type IncomingEvent = PullRequestWebhookEvent | CommentWebhookEvent | ReactionWebhookEvent;

export interface RepositoryConfig {
	readonly secrets?: Readonly<Record<string, string>>;
	readonly config?: Readonly<Record<string, string>>;
	readonly rules?: {
		readonly alwaysRun?: readonly EvidenceKind[];
		readonly skip?: readonly string[];
		readonly scenarioHints?: string;
	};
}

export interface ProofConfig {
	readonly botName: string;
	readonly repositories: Readonly<Record<string, RepositoryConfig>>;
	readonly artifactBaseUrl: string;
	readonly artifactSigningKey: string;
}

export interface RunRecord {
	readonly id: string;
	readonly repo: string;
	readonly number: number;
	readonly headSha: string;
	readonly baseSha: string;
	readonly status: "queued" | "running" | "published" | "ended" | "skipped" | "superseded";
	readonly triggerKind: "automatic" | "explicit";
	readonly triggerId: string;
	readonly explicit: boolean;
	readonly notes?: string;
	readonly createdAt: number;
	readonly startedAt?: number;
	readonly endedAt?: number;
	readonly leaseOwner?: string;
	readonly leaseExpires?: number;
	readonly fence: number;
	readonly revision: number;
	readonly attempts: number;
	readonly checkId?: string;
	readonly checkSha?: string;
	readonly checkConclusion?: CheckConclusion;
	readonly stoppedReason?: string;
	readonly reportBody?: string;
	readonly pr?: PullRequestData;
}
