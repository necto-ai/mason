import assert from "node:assert/strict";
import { test } from "node:test";
import { createConversationSetup } from "../src/agent/setup.ts";

test("conversation setup shares host defaults and lets a child override fields", () => {
	const model = { provider: "test", modelId: "model" };
	const cwd = "/workspace";
	const reset = createConversationSetup(model, cwd, "off", false);
	assert.deepEqual(reset(), { model, cwd, thinkingLevel: "off", modelTools: null });
	const keep = createConversationSetup(model, cwd, "off", true);
	assert.deepEqual(keep(), { model, cwd, thinkingLevel: "off" });
	const overrides = { instructions: "child prompt", maxTurns: 20, extensions: [] };
	assert.deepEqual(reset(overrides), { model, cwd, thinkingLevel: "off", modelTools: null, ...overrides });
});
