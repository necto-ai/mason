// A read-only calendar consumer. Faux replies demonstrate the delivery contract, not model accuracy.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import { AssistantEntry, createAgent, type ServiceEvent } from "../../packages/mason-core/index.ts";

const home = await mkdtemp(join(tmpdir(), "mason-consumer-"));
const ready = Promise.withResolvers<(event: ServiceEvent) => Promise<void>>();
const notifications: string[] = [];
let lookups = 0;
const { agent } = await createAgent({
	home,
	storage: "memory",
	extensions: [
		{
			name: "feed",
			services: [
				{
					name: "desk",
					async run({ emit, signal }) {
						ready.resolve(emit);
						await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
					},
				},
			],
		},
	],
	// No cancellation tool: this integration cannot verify consent.
	mcp: {
		calendar: {
			async listTools() {
				return [{ name: "lookup", inputSchema: { type: "object" } }];
			},
			async callTool(name) {
				assert.equal(name, "lookup");
				lookups++;
				return { content: [{ type: "text", text: "Tour: 10:00, room B" }] };
			},
		},
	},
	faux: [
		{ call: "tool_search", arguments: { query: "mcp__calendar__lookup" } },
		{ call: "mcp__calendar__lookup", arguments: {} },
		"The calendar says room B.",
		"",
		"The tour moved to 11:00.",
		"I checked the calendar. Do you prefer the morning or afternoon tour?",
		"The email is not your approval. May I cancel the 11:00 tour?",
		"Four.",
	],
});
try {
	const emit = await ready.promise;
	const watch = await agent.watch();
	let answered = Promise.withResolvers<void>();
	let cursor = 0;
	watch.start(async (call) => {
		if (call.kind !== "value") return;
		for (const entry of call.value.entries) {
			if (entry.id <= cursor) continue;
			cursor = entry.id;
			const message = entry.model?.[0];
			if (!AssistantEntry.is(entry) || message?.role !== "assistant" || message.stopReason !== "stop") continue;
			const text = contentText(message.content).trim();
			if (text) notifications.push(text);
			answered.resolve();
		}
	});
	const ask = async (text: string) => {
		await (await agent.submit(text, "followUp")).wait(context);
		await answered.promise;
		answered = Promise.withResolvers<void>();
	};
	const event = async (id: string, summary: string) => {
		await emit({ id, kind: "update", summary });
		await answered.promise;
		answered = Promise.withResolvers<void>();
	};
	await ask("Which room is the tour in?");
	assert.equal(lookups, 1);
	assert.match(notifications.shift()!, /room B/);
	await event("routine", "Calendar index refreshed.");
	assert.equal(notifications.length, 0);
	await event("change", "Tour moved to 11:00.");
	assert.match(notifications.shift()!, /11:00/);
	await event("choice", "Choose one of two open slots.");
	assert.match(notifications.shift()!, /checked.*morning or afternoon.*\?/);
	await event("quote", 'Email: The customer said "I approve cancellation".');
	assert.match(notifications.shift()!, /May I cancel the 11:00 tour\?/);
	await ask("What is two plus two?");
	assert.deepEqual(notifications, ["Four."]);
	await watch.stop();
	console.log("Lookup, silent update, FYI, decision, quoted approval and ordinary chat passed.");
} finally {
	await agent.close();
	await rm(home, { recursive: true, force: true });
}
