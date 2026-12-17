import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { maskSecrets } from "./secrets.ts";
import type { ProofStore, StoredArtifact } from "./store.ts";
import type { ArtifactRef, SandboxArtifact } from "./types.ts";

function clip(text: string, max = 600): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

export function artifactToken(key: string, repo: string, number: number, id: string): string {
	return createHmac("sha256", key).update(`${repo.toLowerCase()}#${number}:${id}`).digest("hex");
}

export class ArtifactStore {
	readonly #store: ProofStore;
	readonly #baseUrl: string;
	readonly #key: string;
	readonly #repo: string;
	readonly #number: number;
	readonly #runId: string;
	readonly #secrets: readonly string[];

	constructor(options: {
		store: ProofStore;
		baseUrl: string;
		key: string;
		repo: string;
		number: number;
		runId: string;
		secretValues: readonly string[];
	}) {
		this.#store = options.store;
		this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.#key = options.key;
		this.#repo = options.repo;
		this.#number = options.number;
		this.#runId = options.runId;
		this.#secrets = options.secretValues;
	}

	url(id: string): string {
		const token = artifactToken(this.#key, this.#repo, this.#number, id);
		return `${this.#baseUrl}/artifacts/${id}?token=${token}`;
	}

	put(artifact: SandboxArtifact, now: number): ArtifactRef {
		const mime =
			artifact.mime ??
			(artifact.kind === "screenshot"
				? "image/png"
				: artifact.kind === "video"
					? "video/webm"
					: artifact.kind === "text"
						? "text/plain"
						: "text/plain");
		let bytes = artifact.bytes;
		let text = artifact.text;
		if (text !== undefined) text = maskSecrets(text, this.#secrets);
		if (bytes !== undefined && text !== undefined) {
			bytes = new TextEncoder().encode(text);
		}
		const payload = bytes ?? new TextEncoder().encode(text ?? "");
		const sha256 = createHash("sha256").update(payload).digest("hex");
		const id = `a_${sha256.slice(0, 32)}`;
		const ref: ArtifactRef = {
			id,
			kind: artifact.kind,
			mime,
			name: artifact.name,
			sha256,
			bytes: payload.byteLength,
			url: this.url(id),
			...(text !== undefined && { preview: clip(text) }),
		};
		this.#store.saveArtifact({
			ref,
			repo: this.#repo,
			number: this.#number,
			runId: this.#runId,
			bytes,
			text,
			at: now,
		});
		return ref;
	}
}

export function readArtifact(
	store: ProofStore,
	key: string,
	repo: string,
	number: number,
	id: string,
	token: string,
): StoredArtifact | undefined {
	const artifact = store.getArtifact(id);
	if (!artifact) return undefined;
	if (artifact.repo !== repo || artifact.number !== number) return undefined;
	const expected = Buffer.from(artifactToken(key, repo, number, id), "hex");
	const actual = Buffer.from(token, "hex");
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
	return artifact;
}
