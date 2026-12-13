import { contentText } from "@earendil-works/pi-ai";
import { AssistantEntry, configure, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { deviceTools } from "./tools.ts";

const instructions = `Complete the one task in the user message.
Work in the current workspace. Do not read or modify files outside it.
Never send messages, submit forms, deliver files, start another conversation or take irreversible actions. Leave decisions and approval to the parent.
Only your final message returns to the parent. Give a TL;DR (at most 3 lines), then changes (paths, not contents), verification performed and blockers. Keep it under 4,000 characters.`;

const delegateTool = defineTool({
	name: "delegate",
	description: "Run one self-contained task in a foreground child conversation and return its report.",
	parameters: obj({ task: str({ minLength: 1 }) }),
	callers: ["model"],
	executionMode: "sequential",
	replay: "safe",
	async execute({ task }, api, context) {
		const conversationId = await api.commit(async (tx) => {
			const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
			if (existing) return existing.id;
			const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
			await configure(tx, child.id, {
				extensions: [deviceTools],
				tools: null,
				modelTools: null,
				instructions,
				maxTurns: 20,
			});
			return child.id;
		}, context);
		await api.details({ conversationId }, context);
		const report = (text: string) => ({ output: [{ type: "text" as const, text: text.slice(0, 4000) }] });
		try {
			const child = await api.conversation(conversationId, context);
			if (!child) return report("Delegate failed: child conversation unavailable");
			const input = await child.submit(
				{ type: "input", content: task, requestId: `delegate:${api.taskId}` },
				context,
			);
			const settled = await input.wait(context);
			if (settled.status !== "done") return report(`Delegate ${settled.status}: ${settled.reason}`);
			const { answer } = settled;
			if (answer === undefined) return report("Delegate finished without a text answer");
			const entry = await api.commit((tx) => tx.entry(AssistantEntry, answer), context);
			const message = entry?.model?.[0];
			const text = message?.role === "assistant" ? contentText(message.content) : "";
			return report(text.trim() ? text : "Delegate finished without a text answer");
		} catch {
			context.abortSignal?.throwIfAborted();
			return report("Delegate failed before returning an answer");
		}
	},
});
export const delegate = defineExtension({
	name: "delegate",
	tools: [delegateTool],
	sections: [
		section("delegation", ({ agent }) => {
			const loaded = agent.tools.some((t) => t.name === "delegate");
			if (!loaded && !agent.deferred.some((t) => t.name === "delegate")) return;
			const action = loaded ? "Use delegate" : "Use tool_search to find delegate";
			return `${action} for self-contained workspace tasks involving bulk reading, long investigations or more than five tool calls. Give the objective, report format and constraints. Only the final report returns. Keep decisions and external actions here. Do not retry a stopped helper without asking.`;
		}),
	],
});
