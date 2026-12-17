import { readFile } from "node:fs/promises";
import type { EvidenceKind, ProofConfig, RepositoryConfig } from "./types.ts";

const FORBIDDEN_ENV = new Set(["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_APP_PRIVATE_KEY", "PROOF_GITHUB_TOKEN"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown, label: string): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new TypeError(`${label} must be an object of strings`);
	const out: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof item !== "string") throw new TypeError(`${label}.${key} must be a string`);
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new TypeError(`${label} has an invalid variable name`);
		out[key] = item;
	}
	return out;
}

function parseRepository(value: unknown, label: string): RepositoryConfig {
	if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
	const secrets = stringMap(value.secrets, `${label}.secrets`);
	const config = stringMap(value.config, `${label}.config`);
	const rules = value.rules;
	if (rules !== undefined && !isRecord(rules)) throw new TypeError(`${label}.rules must be an object`);
	const validEvidence = new Set<EvidenceKind>(["ui", "cli", "api", "library", "test", "code"]);
	let parsedRules: RepositoryConfig["rules"];
	if (rules) {
		if (rules.alwaysRun !== undefined) {
			if (
				!Array.isArray(rules.alwaysRun) ||
				!rules.alwaysRun.every((item) => validEvidence.has(item as EvidenceKind))
			)
				throw new TypeError(`${label}.rules.alwaysRun must be evidence kinds`);
		}
		if (
			rules.skip !== undefined &&
			(!Array.isArray(rules.skip) || !rules.skip.every((item) => typeof item === "string"))
		)
			throw new TypeError(`${label}.rules.skip must be an array of rule names`);
		if (rules.scenarioHints !== undefined && typeof rules.scenarioHints !== "string")
			throw new TypeError(`${label}.rules.scenarioHints must be a string`);
		parsedRules = {
			...(Array.isArray(rules.alwaysRun) && { alwaysRun: rules.alwaysRun as EvidenceKind[] }),
			...(Array.isArray(rules.skip) && { skip: rules.skip as string[] }),
			...(typeof rules.scenarioHints === "string" && { scenarioHints: rules.scenarioHints }),
		};
	}
	return {
		...(secrets && { secrets }),
		...(config && { config }),
		...(parsedRules && { rules: parsedRules }),
	};
}

/** Load deployment-level per-repository configuration kept outside Git. */
export async function loadProofConfig(path: string): Promise<ProofConfig> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		throw new Error(
			`${path}: cannot read proof configuration (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (!isRecord(parsed)) throw new TypeError(`${path}: expected a JSON object`);
	const botName = typeof parsed.botName === "string" && parsed.botName.trim() ? parsed.botName.trim() : "proof";
	if (!isRecord(parsed.repositories)) throw new TypeError(`${path}: repositories must be an object`);
	const repositories: Record<string, RepositoryConfig> = {};
	for (const [repo, value] of Object.entries(parsed.repositories)) {
		repositories[repo.toLowerCase()] = parseRepository(value, `${path}: repositories.${repo}`);
	}
	if (typeof parsed.artifactBaseUrl !== "string" || parsed.artifactBaseUrl.trim() === "")
		throw new TypeError(`${path}: artifactBaseUrl must be a non-empty string`);
	if (typeof parsed.artifactSigningKey !== "string" || parsed.artifactSigningKey.length < 16)
		throw new TypeError(`${path}: artifactSigningKey must be at least 16 characters`);
	return {
		botName,
		repositories,
		artifactBaseUrl: parsed.artifactBaseUrl.replace(/\/+$/, ""),
		artifactSigningKey: parsed.artifactSigningKey,
	};
}

export function repositoryConfig(config: ProofConfig, repo: string): RepositoryConfig {
	return config.repositories[repo.toLowerCase()] ?? {};
}

export function allSecretValues(config: ProofConfig, repo: string): string[] {
	const secrets = repositoryConfig(config, repo).secrets ?? {};
	return Object.values(secrets)
		.filter((value) => value.length > 0)
		.sort((a, b) => b.length - a.length);
}

/** Replace secret values anywhere in text. Names are safe to report; values never are. */
export function maskSecrets(text: string, secretValues: readonly string[]): string {
	let out = text;
	for (const value of secretValues) {
		if (value.length === 0) continue;
		out = out.split(value).join("[masked]");
	}
	return out;
}

export function parseRequirement(value: string): { kind: "secret" | "config"; name: string } {
	const match = /^(secret|config):([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
	if (!match) throw new TypeError(`Invalid requirement "${value}"; expected secret:NAME or config:NAME`);
	return { kind: match[1] as "secret" | "config", name: match[2]! };
}

export interface RequirementReport {
	readonly missingSecrets: readonly string[];
	readonly missingConfig: readonly string[];
	readonly env: Readonly<Record<string, string>>;
}

/** Resolve only what the claim declares. Host credentials and fork secrets never enter a sandbox. */
export function resolveRequirements(
	repoConfig: RepositoryConfig,
	requirements: readonly string[],
	isFork: boolean,
): RequirementReport {
	const missingSecrets = new Set<string>();
	const missingConfig = new Set<string>();
	const env: Record<string, string> = {};
	for (const raw of requirements) {
		const { kind, name } = parseRequirement(raw);
		if (FORBIDDEN_ENV.has(name)) {
			if (kind === "secret") missingSecrets.add(name);
			else missingConfig.add(name);
			continue;
		}
		if (kind === "secret") {
			const value = repoConfig.secrets?.[name];
			if (value === undefined || isFork) missingSecrets.add(name);
			else env[name] = value;
		} else {
			const value = repoConfig.config?.[name];
			if (value === undefined) missingConfig.add(name);
			else env[name] = value;
		}
	}
	return {
		missingSecrets: [...missingSecrets].sort(),
		missingConfig: [...missingConfig].sort(),
		env,
	};
}

export function missingRequirementText(report: RequirementReport, isFork: boolean): string | undefined {
	const parts: string[] = [];
	if (report.missingSecrets.length > 0) {
		const suffix = isFork ? " (fork pull requests receive no repository secrets)" : "";
		parts.push(`missing secrets: ${report.missingSecrets.join(", ")}${suffix}`);
	}
	if (report.missingConfig.length > 0) parts.push(`missing config: ${report.missingConfig.join(", ")}`);
	return parts.length > 0 ? parts.join("; ") : undefined;
}

export { FORBIDDEN_ENV };
