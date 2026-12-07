import { contentText } from "@earendil-works/pi-ai";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { AssistantEntry, configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, str } from "@earendil-works/pi-schema";

const instructions = `Complete the one task in the user message.
Work in the current workspace. Do not read or modify files outside it.
Use read, write, edit, and bash as needed. Code Mode can call the same four tools via tools.<name>().
Do not start other conversations or deliver files to the user.
Check the result when possible.
Report what you found, what you changed, and what you could not verify.
Keep your report concise; it is returned to the calling conversation.`;

export function delegation(sandbox: CodemodeSandbox) {
	// Use stock, unwrapped tools and no sections. Nothing from the parent's extension set is inherited.
	const tools = [...CodingTools.tools!, createCodemodeTool({ sandbox, models: false })];
	const childTools = defineExtension({ name: "mason-delegate-tools", tools });
	const delegate = defineTool({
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
					extensions: [childTools],
					tools,
					modelTools: tools,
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
	return { extension: defineExtension({ name: "delegate", tools: [delegate] }), childTools };
}
