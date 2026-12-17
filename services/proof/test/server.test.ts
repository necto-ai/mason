import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startProofServer } from "../index.ts";
import { fixture, makePr, REPO } from "./helpers.ts";

function sign(secret: string, raw: string): string {
	return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

test("HTTP server verifies signed webhooks, runs the worker, and serves artifacts only with access-controlled links", async (t) => {
	const f = await fixture(t);
	await assert.rejects(
		startProofServer({
			service: f.service,
			store: f.store,
			artifactKey: f.config.artifactSigningKey,
			webhookSecret: "",
			port: 0,
		}),
		/webhook secret/,
	);
	const pr = makePr();
	const secret = "webhook-shared-secret";
	const server = await startProofServer({
		service: f.service,
		store: f.store,
		artifactKey: f.config.artifactSigningKey,
		webhookSecret: secret,
		port: 0,
		workerIntervalMs: 5000,
	});
	try {
		const health = await fetch(`${server.url}/healthz`);
		assert.equal(health.status, 200);
		assert.deepEqual(await health.json(), { ok: true });

		const payload = JSON.stringify({
			action: "opened",
			number: 7,
			repository: { full_name: REPO },
			pull_request: {
				title: pr.title,
				body: pr.body,
				base: { sha: pr.baseSha },
				head: { sha: pr.headSha, ref: pr.headRef, repo: { full_name: REPO } },
				user: { login: "author" },
			},
		});
		const bad = await fetch(`${server.url}/webhooks/github`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "bad" },
			body: payload,
		});
		assert.equal(bad.status, 401);
		assert.equal(f.store.listRuns(REPO, 7).length, 0);

		const response = await fetch(`${server.url}/webhooks/github`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "pull_request",
				"x-github-delivery": "delivery-http-1",
				"x-hub-signature-256": sign(secret, payload),
			},
			body: payload,
		});
		assert.equal(response.status, 202);
		const result = (await response.json()) as { accepted: boolean; runId?: string };
		assert.equal(result.accepted, true);

		const deadline = Date.now() + 5000;
		while (
			(f.github.checksFor(REPO, pr.headSha).at(-1)?.conclusion !== "success" ||
				f.store.listRuns(REPO, 7).at(-1)?.status !== "published") &&
			Date.now() < deadline
		)
			await delay(20);
		assert.equal(f.github.checksFor(REPO, pr.headSha).length, 1);
		assert.equal(f.github.checksFor(REPO, pr.headSha)[0]!.conclusion, "success");
		assert.equal(f.github.commentsFor(REPO, 7).length, 1);

		const run = f.store.listRuns(REPO, 7)[0]!;
		const main = f.store.listClaims(run.id).find((claim) => claim.id === "main")!;
		const artifact = main.after!.artifacts[0]!;
		const artifactUrl = new URL(artifact.url!);
		const good = await fetch(`${server.url}${artifactUrl.pathname}${artifactUrl.search}`);
		assert.equal(good.status, 200);
		assert.equal(good.headers.get("content-type"), "image/png");
		assert.equal(good.headers.get("content-security-policy"), "default-src 'none'; sandbox");
		assert.equal(good.headers.get("x-content-type-options"), "nosniff");
		assert.deepEqual(new Uint8Array(await good.arrayBuffer()), Uint8Array.from([1, 2, 3, 5]));
		const badToken = await fetch(`${server.url}${artifactUrl.pathname}?token=${"0".repeat(64)}`);
		assert.equal(badToken.status, 404);
		const missing = await fetch(`${server.url}/artifacts/does-not-exist?token=x`);
		assert.equal(missing.status, 404);
		const notFound = await fetch(`${server.url}/other`);
		assert.equal(notFound.status, 404);
	} finally {
		await server.close();
	}
});
