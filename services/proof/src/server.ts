import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readArtifact } from "./artifacts.ts";
import type { ProofService } from "./engine.ts";
import type { ProofStore } from "./store.ts";

export interface ProofServerOptions {
	readonly service: ProofService;
	readonly store: ProofStore;
	readonly artifactKey: string;
	readonly webhookSecret: string;
	readonly host?: string;
	readonly port?: number;
	readonly workerId?: string;
	readonly workerIntervalMs?: number;
	readonly log?: (message: string) => void;
}

export interface ProofServer {
	readonly url: string;
	close(): Promise<void>;
}

const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

function send(
	response: ServerResponse,
	status: number,
	body: string | Uint8Array,
	type = "application/json",
	extra: Record<string, string> = {},
): void {
	response.writeHead(status, {
		"content-type": type,
		"content-length": typeof body === "string" ? Buffer.byteLength(body) : body.byteLength,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		...extra,
	});
	response.end(body);
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > limit) throw new Error("body too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}

/** HTTP surface for the host service: signed GitHub webhooks, host artifact links, health and worker loop. */
export async function startProofServer(options: ProofServerOptions): Promise<ProofServer> {
	if (typeof options.webhookSecret !== "string" || options.webhookSecret.length === 0)
		throw new TypeError("Proof server requires a non-empty GitHub webhook secret");
	const log = options.log ?? (() => {});
	const interval = options.workerIntervalMs ?? 2_000;
	let closed = false;
	let busy = false;
	const tick = async () => {
		if (closed || busy) return;
		busy = true;
		try {
			while (!closed) {
				const outcome = await options.service.runNext(options.workerId ?? "proof-worker");
				if (!outcome) break;
			}
		} catch (error) {
			log(`proof: worker failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			busy = false;
		}
	};
	const timer = setInterval(() => void tick(), interval);
	timer.unref?.();
	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (request.method === "GET" && url.pathname === "/healthz") {
				send(response, 200, JSON.stringify({ ok: true }));
				return;
			}
			if (request.method === "POST" && url.pathname === "/webhooks/github") {
				let raw: string;
				try {
					raw = (await readBody(request, MAX_WEBHOOK_BYTES)).toString("utf8");
				} catch {
					send(response, 413, JSON.stringify({ error: "payload too large" }));
					return;
				}
				const headers = {
					"x-github-event": String(request.headers["x-github-event"] ?? ""),
					...(request.headers["x-hub-signature-256"] !== undefined && {
						"x-hub-signature-256": String(request.headers["x-hub-signature-256"]),
					}),
					...(request.headers["x-github-delivery"] !== undefined && {
						"x-github-delivery": String(request.headers["x-github-delivery"]),
					}),
				};
				try {
					const result = await options.service.handleRawWebhook(headers, raw, options.webhookSecret);
					send(response, 202, JSON.stringify(result));
					setImmediate(() => void tick());
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (/signature/i.test(message)) send(response, 401, JSON.stringify({ error: "invalid signature" }));
					else {
						log(`proof: webhook failed: ${message}`);
						send(response, 500, JSON.stringify({ error: "webhook handling failed" }));
					}
				}
				return;
			}
			const artifactMatch = /^\/artifacts\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
			if (request.method === "GET" && artifactMatch) {
				const id = artifactMatch[1]!;
				const stored = options.store.getArtifact(id);
				const token = url.searchParams.get("token") ?? "";
				const artifact = stored
					? readArtifact(options.store, options.artifactKey, stored.repo, stored.number, id, token)
					: undefined;
				if (!artifact) {
					send(response, 404, JSON.stringify({ error: "not found" }));
					return;
				}
				const safeHeaders = {
					"content-security-policy": "default-src 'none'; sandbox",
					"content-disposition": "inline",
				};
				if (artifact.bytes) send(response, 200, artifact.bytes, artifact.ref.mime, safeHeaders);
				else if (artifact.text !== undefined) send(response, 200, artifact.text, artifact.ref.mime, safeHeaders);
				else send(response, 404, JSON.stringify({ error: "not found" }));
				return;
			}
			send(response, 404, JSON.stringify({ error: "not found" }));
		})().catch((error) => {
			log(`proof: request failed: ${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) send(response, 500, JSON.stringify({ error: "internal error" }));
			else response.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Proof server did not bind a TCP port");
	void tick();
	return {
		url: `http://${options.host ?? "127.0.0.1"}:${address.port}`,
		async close() {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
