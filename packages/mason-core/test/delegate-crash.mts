import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createAgent } from "../index.ts";

const [home, task] = process.argv.slice(2) as [string, string];
const { agent } = await createAgent({
	home,
	faux: [
		{ call: "codemode", arguments: { code: `return await tools.delegate(${JSON.stringify({ task })});` } },
		"original child report",
	],
	extensions: [
		defineExtension({
			name: "stop-before-delegate-report",
			wraps: [
				{
					tool: "delegate",
					wrap: (tool: ToolRegistration): ToolRegistration => ({
						...tool,
						async execute(args, api, ctx) {
							await tool.execute(args, api, ctx);
							const checkpoint = await api.commit(async (tx) => {
								const {
									items: [child],
								} = await tx.scanConversations({ ownerTaskId: api.taskId }, 1);
								assert.ok(child);
								const input = await tx.submissionByRequest(child.id, `delegate:${api.taskId}`);
								assert.equal(input?.status, "done");
								return { child: child.id, submission: input.id, answer: input.answer };
							}, ctx);
							process.send?.(checkpoint);
							process.kill(process.pid, "SIGSTOP");
							return new Promise<never>(() => undefined);
						},
					}),
				},
			],
		}),
	],
});
await agent.submit("Hand off", "followUp");
await agent.conversation.waitForIdle(context);
