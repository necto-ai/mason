import { createHmac, timingSafeEqual } from "node:crypto";
import type {
	CheckConclusion,
	CommentWebhookEvent,
	EvidenceKind,
	IncomingEvent,
	Permission,
	PullRequestData,
	PullRequestFile,
	PullRequestWebhookEvent,
	ReactionWebhookEvent,
	RepositoryConfig,
} from "./types.ts";

export function verifyWebhookSignature(secret: string, raw: string, signature: string): boolean {
	if (!signature.startsWith("sha256=")) return false;
	const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
	const a = Buffer.from(expected);
	const b = Buffer.from(signature);
	return a.length === b.length && timingSafeEqual(a, b);
}

export interface WebhookHeaders {
	readonly "x-github-event": string;
	readonly "x-hub-signature-256"?: string;
	readonly "x-github-delivery"?: string;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function minimalPr(payload: Record<string, unknown>): PullRequestData {
	const pr = record(payload.pull_request);
	const repo = record(payload.repository);
	const base = record(pr.base);
	const head = record(pr.head);
	const headRepo = record(head.repo);
	const repoFull = text(repo.full_name);
	return {
		repo: repoFull,
		number: Number(payload.number ?? pr.number ?? 0),
		title: text(pr.title),
		body: text(pr.body),
		diff: "",
		baseSha: text(base.sha),
		headSha: text(head.sha),
		headRef: text(head.ref),
		isFork: text(headRepo.full_name) !== "" && text(headRepo.full_name).toLowerCase() !== repoFull.toLowerCase(),
		author: text(record(pr.user).login),
		commits: [],
		files: [],
	};
}

export function parseWebhook(headers: WebhookHeaders, raw: string, secret?: string): IncomingEvent | undefined {
	if (secret !== undefined) {
		const signature = headers["x-hub-signature-256"] ?? "";
		if (!verifyWebhookSignature(secret, raw, signature)) throw new Error("Invalid GitHub webhook signature");
	}
	const eventName = headers["x-github-event"];
	const payload = JSON.parse(raw) as Record<string, unknown>;
	const triggerId =
		headers["x-github-delivery"] ?? `${eventName}:${text(record(payload.pull_request).id)}:${Date.now()}`;
	if (eventName === "pull_request") {
		const action = text(payload.action);
		if (!["opened", "reopened", "ready_for_review", "synchronize", "closed", "edited"].includes(action))
			return undefined;
		const pr = minimalPr(payload);
		const event: PullRequestWebhookEvent = {
			kind: "pull_request",
			action: action as PullRequestWebhookEvent["action"],
			triggerId,
			deliveryId: triggerId,
			pr,
		};
		return event;
	}
	if (eventName === "issue_comment") {
		const issue = record(payload.issue);
		if (!issue.pull_request) return undefined;
		const repo = record(payload.repository);
		const comment = record(payload.comment);
		const event: CommentWebhookEvent = {
			kind: "comment",
			triggerId,
			repo: text(repo.full_name),
			number: Number(issue.number),
			commentId: String(comment.id ?? triggerId),
			body: text(comment.body),
			actor: text(record(comment.user).login),
		};
		return event;
	}
	if (eventName === "pull_request_review_comment") {
		const pr = record(payload.pull_request);
		const repo = record(payload.repository);
		const comment = record(payload.comment);
		const event: CommentWebhookEvent = {
			kind: "comment",
			triggerId,
			repo: text(repo.full_name),
			number: Number(pr.number ?? 0),
			commentId: String(comment.id ?? triggerId),
			body: text(comment.body),
			actor: text(record(comment.user).login),
		};
		return event;
	}
	if (eventName === "reaction") {
		const issue = record(payload.issue);
		const pr = record(payload.pull_request);
		const repo = record(payload.repository);
		const comment = record(payload.comment);
		const event: ReactionWebhookEvent = {
			kind: "reaction",
			action: text(payload.action),
			triggerId,
			repo: text(repo.full_name),
			number: Number(issue.number ?? pr.number ?? 0),
			commentId: String(comment.id ?? ""),
			reaction: text(payload.reaction) || text(record(payload).content),
			actor: text(record(payload.sender).login),
		};
		return event;
	}
	return undefined;
}

export interface CheckRunInput {
	readonly title: string;
	readonly summary: string;
	readonly conclusion: CheckConclusion;
	readonly externalId?: string;
}

export interface GitHubApi {
	getPullRequest(repo: string, number: number): Promise<PullRequestData>;
	getPermission(repo: string, actor: string): Promise<Permission>;
	findCommentByMarker(repo: string, number: number, marker: string): Promise<string | undefined>;
	createComment(repo: string, number: number, body: string): Promise<string>;
	updateComment(repo: string, commentId: string, body: string): Promise<void>;
	compareFiles?(repo: string, baseSha: string, headSha: string): Promise<readonly PullRequestFile[]>;
	findCheckRunByExternalId(repo: string, sha: string, externalId: string): Promise<string | undefined>;
	createCheckRun(repo: string, sha: string, input: CheckRunInput): Promise<string>;
	updateCheckRun(repo: string, checkId: string, input: CheckRunInput): Promise<void>;
}

export interface StoredComment {
	readonly id: string;
	readonly repo: string;
	readonly number: number;
	body: string;
}

export interface StoredCheck {
	readonly id: string;
	readonly repo: string;
	readonly sha: string;
	title: string;
	summary: string;
	conclusion: CheckConclusion;
	externalId?: string;
}

export class FakeGitHub implements GitHubApi {
	readonly #prs = new Map<string, PullRequestData>();
	readonly #permissions = new Map<string, Permission>();
	readonly #comments: StoredComment[] = [];
	readonly #checks: StoredCheck[] = [];
	readonly #sequence = { value: 0 };
	readonly calls: string[] = [];

	setPullRequest(pr: PullRequestData): void {
		this.#prs.set(`${pr.repo.toLowerCase()}#${pr.number}`, pr);
	}

	setPermission(repo: string, actor: string, permission: Permission): void {
		this.#permissions.set(`${repo.toLowerCase()}:${actor}`, permission);
	}

	get comments(): readonly StoredComment[] {
		return this.#comments;
	}

	get checks(): readonly StoredCheck[] {
		return this.#checks;
	}

	commentsFor(repo: string, number: number): StoredComment[] {
		return this.#comments.filter(
			(comment) => comment.repo.toLowerCase() === repo.toLowerCase() && comment.number === number,
		);
	}

	checksFor(repo: string, sha: string): StoredCheck[] {
		return this.#checks.filter((check) => check.repo.toLowerCase() === repo.toLowerCase() && check.sha === sha);
	}

	async getPullRequest(repo: string, number: number): Promise<PullRequestData> {
		const pr = this.#prs.get(`${repo.toLowerCase()}#${number}`);
		if (!pr) throw new Error(`Unknown pull request ${repo}#${number}`);
		return pr;
	}

	async getPermission(repo: string, actor: string): Promise<Permission> {
		return this.#permissions.get(`${repo.toLowerCase()}:${actor}`) ?? "none";
	}

	async findCommentByMarker(repo: string, number: number, marker: string): Promise<string | undefined> {
		return this.#comments.find(
			(comment) =>
				comment.repo.toLowerCase() === repo.toLowerCase() &&
				comment.number === number &&
				comment.body.includes(marker),
		)?.id;
	}

	async createComment(repo: string, number: number, body: string): Promise<string> {
		this.calls.push("createComment");
		const id = `comment-${++this.#sequence.value}`;
		this.#comments.push({ id, repo, number, body });
		return id;
	}

	async updateComment(_repo: string, commentId: string, body: string): Promise<void> {
		this.calls.push("updateComment");
		const comment = this.#comments.find((entry) => entry.id === commentId);
		if (!comment) throw new Error(`Unknown comment ${commentId}`);
		comment.body = body;
	}

	async findCheckRunByExternalId(repo: string, sha: string, externalId: string): Promise<string | undefined> {
		return this.#checks.find(
			(check) =>
				check.repo.toLowerCase() === repo.toLowerCase() && check.sha === sha && check.externalId === externalId,
		)?.id;
	}

	async createCheckRun(repo: string, sha: string, input: CheckRunInput): Promise<string> {
		this.calls.push("createCheckRun");
		const id = `check-${++this.#sequence.value}`;
		this.#checks.push({ id, repo, sha, ...input });
		return id;
	}

	async updateCheckRun(_repo: string, checkId: string, input: CheckRunInput): Promise<void> {
		this.calls.push("updateCheckRun");
		const check = this.#checks.find((entry) => entry.id === checkId);
		if (!check) throw new Error(`Unknown check run ${checkId}`);
		check.title = input.title;
		check.summary = input.summary;
		check.conclusion = input.conclusion;
	}
}

/** Minimal GitHub REST client for deployment; credentials stay on the host. */
export class HttpGitHub implements GitHubApi {
	readonly #token: string;
	readonly #api: string;

	constructor(options: { token: string; api?: string }) {
		this.#token = options.token;
		this.#api = options.api ?? "https://api.github.com";
	}

	async #request(path: string, init: RequestInit = {}, accept = "application/vnd.github+json"): Promise<Response> {
		const response = await fetch(`${this.#api}${path}`, {
			...init,
			headers: {
				accept,
				authorization: `Bearer ${this.#token}`,
				"x-github-api-version": "2022-11-28",
				...(init.body ? { "content-type": "application/json" } : {}),
				...(init.headers ?? {}),
			},
		});
		if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path}`);
		return response;
	}

	async #fetchInstructions(repo: string, sha: string): Promise<string | undefined> {
		try {
			const treeRes = await this.#request(`/repos/${repo}/git/trees/${sha}?recursive=1`);
			const tree = (await treeRes.json()) as { tree?: { path: string; type: string }[] };
			const paths = (tree.tree ?? [])
				.filter(
					(entry) => entry.type === "blob" && (entry.path === "AGENTS.md" || entry.path.endsWith("/AGENTS.md")),
				)
				.map((entry) => entry.path)
				.sort()
				.slice(0, 24);
			const parts: string[] = [];
			for (const path of paths) {
				const response = await this.#request(
					`/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
					{},
					"application/vnd.github.raw+json",
				);
				parts.push(`# ${path}\n${(await response.text()).slice(0, 64_000)}`);
			}
			return parts.length > 0 ? parts.join("\n\n") : undefined;
		} catch {
			return undefined;
		}
	}

	async #fetchRules(repo: string, sha: string): Promise<RepositoryConfig["rules"] | undefined> {
		try {
			const response = await this.#request(
				`/repos/${repo}/contents/${encodeURIComponent(".proof")}/${encodeURIComponent("rules.json")}?ref=${sha}`,
				{},
				"application/vnd.github.raw+json",
			);
			const parsed = JSON.parse(await response.text()) as Record<string, unknown>;
			const validEvidence = new Set<EvidenceKind>(["ui", "cli", "api", "library", "test", "code"]);
			const rules: RepositoryConfig["rules"] = {};
			if (
				Array.isArray(parsed.alwaysRun) &&
				parsed.alwaysRun.every((item) => validEvidence.has(item as EvidenceKind))
			)
				Object.assign(rules, { alwaysRun: parsed.alwaysRun as EvidenceKind[] });
			if (Array.isArray(parsed.skip) && parsed.skip.every((item) => typeof item === "string"))
				Object.assign(rules, { skip: parsed.skip as string[] });
			if (typeof parsed.scenarioHints === "string") Object.assign(rules, { scenarioHints: parsed.scenarioHints });
			return Object.keys(rules).length > 0 ? rules : undefined;
		} catch {
			return undefined;
		}
	}

	async getPullRequest(repo: string, number: number): Promise<PullRequestData> {
		const [prRes, filesRes, commitsRes, reviewsRes, commentsRes, diffRes] = await Promise.all([
			this.#request(`/repos/${repo}/pulls/${number}`),
			this.#request(`/repos/${repo}/pulls/${number}/files?per_page=100`),
			this.#request(`/repos/${repo}/pulls/${number}/commits?per_page=100`),
			this.#request(`/repos/${repo}/pulls/${number}/reviews?per_page=100`),
			this.#request(`/repos/${repo}/issues/${number}/comments?per_page=100`),
			this.#request(`/repos/${repo}/pulls/${number}`, {}, "application/vnd.github.v3.diff"),
		]);
		const pr = (await prRes.json()) as Record<string, any>;
		const files = ((await filesRes.json()) as Record<string, any>[]).map(
			(file): PullRequestFile => ({
				path: String(file.filename),
				...(file.status === "generated" && { generated: true }),
			}),
		);
		const commits = ((await commitsRes.json()) as Record<string, any>[]).map((commit) => ({
			sha: String(commit.sha),
			message: String(commit.commit?.message ?? ""),
		}));
		const reviews = ((await reviewsRes.json()) as Record<string, any>[]).map((review) =>
			`${review.state ?? ""} ${review.body ?? ""}`.trim(),
		);
		const comments = ((await commentsRes.json()) as Record<string, any>[]).map((comment) =>
			String(comment.body ?? ""),
		);
		const repoFull = String(pr.base?.repo?.full_name ?? repo);
		const headSha = String(pr.head?.sha ?? "");
		const [instructions, rules] = await Promise.all([
			this.#fetchInstructions(repo, headSha),
			this.#fetchRules(repo, headSha),
		]);
		return {
			repo,
			number,
			title: String(pr.title ?? ""),
			body: String(pr.body ?? ""),
			diff: await diffRes.text(),
			baseSha: String(pr.base?.sha ?? ""),
			headSha,
			headRef: String(pr.head?.ref ?? ""),
			isFork: String(pr.head?.repo?.full_name ?? repoFull).toLowerCase() !== repoFull.toLowerCase(),
			author: String(pr.user?.login ?? ""),
			commits,
			files,
			reviews,
			comments,
			...(instructions && { instructions }),
			...(rules && { rules }),
		};
	}

	async getPermission(repo: string, actor: string): Promise<Permission> {
		const response = await this.#request(`/repos/${repo}/collaborators/${actor}/permission`);
		const body = (await response.json()) as { permission?: string };
		const permission = body.permission;
		if (
			permission === "admin" ||
			permission === "maintain" ||
			permission === "write" ||
			permission === "triage" ||
			permission === "read"
		)
			return permission;
		return permission === "push" ? "write" : permission === "pull" ? "read" : "none";
	}

	async findCommentByMarker(repo: string, number: number, marker: string): Promise<string | undefined> {
		for (let page = 1; page <= 10; page++) {
			const response = await this.#request(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
			const items = (await response.json()) as { id: number; body?: string }[];
			const found = items.find((item) => (item.body ?? "").includes(marker));
			if (found) return String(found.id);
			if (items.length < 100) break;
		}
		return undefined;
	}

	async createComment(repo: string, number: number, body: string): Promise<string> {
		const response = await this.#request(`/repos/${repo}/issues/${number}/comments`, {
			method: "POST",
			body: JSON.stringify({ body }),
		});
		return String(((await response.json()) as { id: number }).id);
	}

	async updateComment(repo: string, commentId: string, body: string): Promise<void> {
		await this.#request(`/repos/${repo}/issues/comments/${commentId}`, {
			method: "PATCH",
			body: JSON.stringify({ body }),
		});
	}

	async compareFiles(repo: string, baseSha: string, headSha: string): Promise<readonly PullRequestFile[]> {
		const response = await this.#request(`/repos/${repo}/compare/${baseSha}...${headSha}?per_page=100`);
		const body = (await response.json()) as { files?: { filename?: string; status?: string }[] };
		return (body.files ?? [])
			.map((file) => String(file.filename ?? ""))
			.filter((path) => path !== "")
			.map((path) => ({ path }));
	}

	async findCheckRunByExternalId(repo: string, sha: string, externalId: string): Promise<string | undefined> {
		const response = await this.#request(`/repos/${repo}/commits/${sha}/check-runs?check_name=proof&per_page=100`);
		const body = (await response.json()) as { check_runs?: { id: number; external_id?: string }[] };
		const found = (body.check_runs ?? []).find((check) => check.external_id === externalId);
		return found ? String(found.id) : undefined;
	}

	async createCheckRun(repo: string, sha: string, input: CheckRunInput): Promise<string> {
		const response = await this.#request(`/repos/${repo}/check-runs`, {
			method: "POST",
			body: JSON.stringify({
				name: "proof",
				head_sha: sha,
				status: "completed",
				conclusion: input.conclusion,
				external_id: input.externalId,
				output: { title: input.title, summary: input.summary },
			}),
		});
		return String(((await response.json()) as { id: number }).id);
	}

	async updateCheckRun(repo: string, checkId: string, input: CheckRunInput): Promise<void> {
		await this.#request(`/repos/${repo}/check-runs/${checkId}`, {
			method: "PATCH",
			body: JSON.stringify({
				status: "completed",
				conclusion: input.conclusion,
				output: { title: input.title, summary: input.summary },
			}),
		});
	}
}
