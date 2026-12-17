import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	type ClaimDraft,
	FakeGitHub,
	MasonPlanner,
	type PlanInput,
	type ProofClock,
	type ProofConfig,
	type ProofLimits,
	ProofService,
	ProofStore,
	type PullRequestData,
	type SandboxCreateInput,
	type SandboxFactory,
	type SandboxObservation,
	type SandboxRunRequest,
	type SandboxSession,
} from "../index.ts";

export const REPO = "necto-ai/demo";
export const BASE = "b".repeat(40);
export const SHA1 = "1".repeat(40);
export const SHA2 = "2".repeat(40);
export const SHA3 = "3".repeat(40);
export const SHA4 = "4".repeat(40);

export function makePr(overrides: Partial<PullRequestData> = {}): PullRequestData {
	return {
		repo: REPO,
		number: 7,
		title: "Change the greeting",
		body: "It should now say new.",
		diff: "diff --git a/src/greeting.ts b/src/greeting.ts",
		baseSha: BASE,
		headSha: SHA1,
		headRef: "feat/greeting",
		isFork: false,
		author: "author",
		commits: [{ sha: SHA1, message: "Change greeting" }],
		files: [{ path: "src/greeting.ts" }],
		reviews: [],
		comments: [],
		instructions: "Run npm test for changes.",
		...overrides,
	};
}

export function baselineClaims(): ClaimDraft[] {
	return [
		{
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
				stubbed: ["analytics"],
				notRun: ["email"],
			},
		},
		{
			id: "help",
			role: "supporting",
			text: "Help remains reachable",
			evidence: "api",
			plan: "Request GET /help",
			scenario: {
				description: "GET /help",
				affects: ["docs/**"],
				expectsBefore: { contains: "help" },
				expectsAfter: { contains: "help" },
			},
		},
	];
}

export function defaultObservation(request: SandboxRunRequest): SandboxObservation {
	if (request.claimId === "main") {
		const output = request.role === "before" ? "old greeting" : "new greeting";
		return {
			exitCode: 0,
			output,
			artifacts: [
				{
					kind: "screenshot",
					name: `${request.role}.png`,
					mime: "image/png",
					bytes: Uint8Array.from([1, 2, 3, request.role === "before" ? 4 : 5]),
				},
			],
		};
	}
	if (request.claimId === "help") return { exitCode: 0, output: "help text" };
	if (request.claimId === "badge")
		return { exitCode: 0, output: request.role === "before" ? "nothing here" : "badge shown" };
	if (request.claimId === "failing") return { exitCode: 0, output: "unexpected output" };
	return { exitCode: 0, output: request.role === "before" ? "before" : "after" };
}

export interface FakeSandboxCall {
	readonly input: SandboxCreateInput;
	readonly request: SandboxRunRequest;
}

export class FakeSandbox implements SandboxFactory {
	readonly creates: SandboxCreateInput[] = [];
	readonly calls: FakeSandboxCall[] = [];
	readonly sessions: { id: string; disposed: boolean }[] = [];
	readonly #handler: (
		request: SandboxRunRequest,
		input: SandboxCreateInput,
		sessionIndex: number,
	) => Promise<SandboxObservation> | SandboxObservation;
	#sequence = 0;

	constructor(
		handler: (
			request: SandboxRunRequest,
			input: SandboxCreateInput,
			sessionIndex: number,
		) => Promise<SandboxObservation> | SandboxObservation = (request) => defaultObservation(request),
	) {
		this.#handler = handler;
	}

	async create(input: SandboxCreateInput): Promise<SandboxSession> {
		const sessionIndex = this.creates.length;
		this.creates.push(input);
		const record = { id: `sandbox-${++this.#sequence}`, disposed: false };
		this.sessions.push(record);
		return {
			id: record.id,
			run: async (request) => {
				this.calls.push({ input, request });
				return this.#handler(request, input, sessionIndex);
			},
			dispose: async () => {
				record.disposed = true;
			},
		};
	}
}

export function makeConfig(overrides: Partial<ProofConfig> = {}): ProofConfig {
	return {
		botName: "proof",
		repositories: { [REPO]: {} },
		artifactBaseUrl: "https://proof.example",
		artifactSigningKey: "0123456789abcdef-test-key",
		...overrides,
	};
}

export function makePlanner(
	homeRoot: string,
	plans: ClaimDraft[] | ((input: PlanInput) => ClaimDraft[]),
): { planner: MasonPlanner; seen: PlanInput[] } {
	const seen: PlanInput[] = [];
	const planner = new MasonPlanner({
		homeRoot,
		faux: (input) => {
			seen.push(input);
			const claims = typeof plans === "function" ? plans(input) : plans;
			return [JSON.stringify({ claims })];
		},
	});
	return { planner, seen };
}

export interface FixtureOptions {
	readonly claims?: ClaimDraft[] | ((input: PlanInput) => ClaimDraft[]);
	readonly handler?: (
		request: SandboxRunRequest,
		input: SandboxCreateInput,
		sessionIndex: number,
	) => Promise<SandboxObservation> | SandboxObservation;
	readonly pr?: PullRequestData;
	readonly config?: Partial<ProofConfig>;
	readonly limits?: Partial<ProofLimits>;
	readonly clock?: ProofClock;
	readonly github?: FakeGitHub;
	readonly store?: ProofStore;
}

export async function fixture(t: Pick<TestContext, "after">, options: FixtureOptions = {}) {
	const homeRoot = await mkdtemp(join(tmpdir(), "proof-test-"));
	const planner = makePlanner(homeRoot, options.claims ?? baselineClaims());
	const github = options.github ?? new FakeGitHub();
	const pr = options.pr ?? makePr();
	github.setPullRequest(pr);
	if (!options.github) {
		github.setPermission(REPO, "writer", "write");
		github.setPermission(REPO, "admin", "admin");
		github.setPermission(REPO, "reader", "read");
	}
	const sandbox = new FakeSandbox(options.handler);
	const store = options.store ?? ProofStore.memory();
	const config = makeConfig(options.config);
	const service = new ProofService({
		store,
		config,
		github,
		planner: planner.planner,
		sandbox,
		...(options.clock && { clock: options.clock }),
		...(options.limits && { limits: options.limits }),
	});
	t.after(async () => {
		if (!options.github) github.setPullRequest(pr);
		await rm(homeRoot, { recursive: true, force: true });
		store.close();
	});
	return { service, store, github, sandbox, config, planner, seen: planner.seen, homeRoot, pr };
}

export async function settle(run: Promise<unknown> | undefined): Promise<void> {
	if (run) await run;
}

export function assertMasked(text: string, secretValues: readonly string[]): void {
	for (const secret of secretValues) assert.equal(text.includes(secret), false, `secret value leaked: ${secret}`);
}
