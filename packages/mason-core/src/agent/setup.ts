import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type AgentChange, configure, type ModelRef, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { MasonExtension } from "../proactive/events.ts";

export type ConversationSetup = (overrides?: AgentChange) => AgentChange;

export async function createChildConversation(
	tx: Tx,
	taskId: TaskId,
	setup: ConversationSetup,
	overrides?: AgentChange,
) {
	const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
	await configure(tx, child.id, setup(overrides));
	return child.id;
}

export function createConversationSetup(
	model: ModelRef,
	cwd: string,
	thinkingLevel: ModelThinkingLevel,
	keepLoadedTools: boolean,
): ConversationSetup {
	const base: AgentChange = {
		model,
		cwd,
		thinkingLevel,
		...(keepLoadedTools ? {} : { modelTools: null }),
	};
	return (overrides = {}) => ({ ...base, ...overrides });
}

export function declaresSoleModelTool(extension: MasonExtension) {
	const tools = extension.tools ?? [];
	const [tool] = tools;
	return (
		tools.length === 1 &&
		tool !== undefined &&
		tool.callers !== undefined &&
		!tool.callers.includes("tools") &&
		tool.replay === "safe" &&
		tool.name.replaceAll("_", "-") === extension.name
	);
}

export function conversationExtensions(extensions: readonly MasonExtension[]) {
	return extensions.map((extension) => ({
		...extension,
		tools: extension.tools?.map((tool) =>
			declaresSoleModelTool(extension) ? tool : { ...tool, deferred: true as const },
		),
	}));
}
