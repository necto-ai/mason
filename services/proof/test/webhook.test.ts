import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { parseWebhook, verifyWebhookSignature } from "../index.ts";

function sign(secret: string, raw: string): string {
	return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

test("webhook signature verification rejects missing, malformed and wrong signatures", () => {
	const raw = '{"action":"opened"}';
	const good = sign("shared-secret", raw);
	assert.equal(verifyWebhookSignature("shared-secret", raw, good), true);
	assert.equal(verifyWebhookSignature("shared-secret", raw, sign("other", raw)), false);
	assert.equal(verifyWebhookSignature("shared-secret", raw, "sha1=abc"), false);
	assert.equal(verifyWebhookSignature("shared-secret", raw, ""), false);
	assert.throws(() => parseWebhook({ "x-github-event": "pull_request" }, "{}", "shared-secret"), /signature/);
});

test("parseWebhook extracts pull_request, comment and reaction fixtures", () => {
	const prPayload = JSON.stringify({
		action: "synchronize",
		number: 7,
		repository: { full_name: "necto-ai/demo" },
		pull_request: {
			title: "Greeting",
			body: "Body",
			base: { sha: "b".repeat(40) },
			head: { sha: "1".repeat(40), ref: "feat/greeting", repo: { full_name: "fork/demo" } },
			user: { login: "author" },
		},
	});
	const prEvent = parseWebhook({ "x-github-event": "pull_request", "x-github-delivery": "delivery-1" }, prPayload);
	assert.equal(prEvent?.kind, "pull_request");
	if (prEvent?.kind === "pull_request") {
		assert.equal(prEvent.action, "synchronize");
		assert.equal(prEvent.triggerId, "delivery-1");
		assert.equal(prEvent.pr.repo, "necto-ai/demo");
		assert.equal(prEvent.pr.number, 7);
		assert.equal(prEvent.pr.headSha, "1".repeat(40));
		assert.equal(prEvent.pr.baseSha, "b".repeat(40));
		assert.equal(prEvent.pr.isFork, true);
		assert.equal(prEvent.pr.author, "author");
	}

	const commentPayload = JSON.stringify({
		repository: { full_name: "necto-ai/demo" },
		issue: { number: 7, pull_request: {} },
		comment: { id: 99, body: "@proof prove it", user: { login: "writer" } },
	});
	const commentEvent = parseWebhook(
		{ "x-github-event": "issue_comment", "x-github-delivery": "delivery-2" },
		commentPayload,
	);
	assert.equal(commentEvent?.kind, "comment");
	if (commentEvent?.kind === "comment") {
		assert.equal(commentEvent.number, 7);
		assert.equal(commentEvent.commentId, "99");
		assert.equal(commentEvent.actor, "writer");
		assert.equal(commentEvent.body, "@proof prove it");
	}

	const reactionPayload = JSON.stringify({
		reaction: "-1",
		repository: { full_name: "necto-ai/demo" },
		issue: { number: 7, pull_request: {} },
		comment: { id: 99 },
		sender: { login: "writer" },
	});
	const reaction = parseWebhook({ "x-github-event": "reaction", "x-github-delivery": "delivery-3" }, reactionPayload);
	assert.equal(reaction?.kind, "reaction");
	if (reaction?.kind === "reaction") {
		assert.equal(reaction.commentId, "99");
		assert.equal(reaction.reaction, "-1");
		assert.equal(reaction.actor, "writer");
	}

	assert.equal(
		parseWebhook({ "x-github-event": "push" }, JSON.stringify({ repository: { full_name: "necto-ai/demo" } })),
		undefined,
	);
});
