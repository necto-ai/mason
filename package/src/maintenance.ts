import type { Context } from "@earendil-works/chord/context";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	CompactionTask,
	type Conversation,
	DEFAULT_COMPACTION_POLICY,
	defineDoc,
	defineExtension,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	LiveDoc,
	type RunSummary,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { revision } from "./revision.ts";

const Progress = defineDoc<{ compaction?: TaskId; revision?: TaskId }>({
	kind: "mason.revision-progress",
	version: 1,
	scope: "task",
	initial: () => ({}),
	checkpointWhen: () => true,
});

export function automaticMaintenance(
	getRoot: () => { root: Conversation; harness: Harness },
	task: ReturnType<typeof revision>["task"] | undefined,
) {
	async function afterRun({ answer }: RunSummary, api: HookApi, context: Context): Promise<undefined> {
		const { root, harness } = getRoot();
		if (api.conversationId !== root.id) return;
		const message = (await api.entry(answer, context))?.model?.[0];
		if (
			message?.role !== "assistant" ||
			calculateContextTokens(message.usage) < DEFAULT_COMPACTION_POLICY.backgroundTokens
		)
			return;
		if (task !== undefined) {
			const revision = await root.commit(async (tx) => {
				const progress = await tx.doc(Progress, api.taskId);
				progress.revision ??= await tx.createTask(task, null, { ownership: { kind: "task", taskId: api.taskId } });
				return progress.revision;
			}, context);
			await harness.waitForTask(revision, context);
		}
		const id = await root.commit(async (tx) => {
			const progress = await tx.doc(Progress, api.taskId);
			if (progress.compaction !== undefined) return progress.compaction;
			// Own the compaction under this run so its summary lands before queued input.
			const id = await tx.createTask(
				CompactionTask,
				{ reason: "threshold" },
				{ ownership: { kind: "task", taskId: api.taskId } },
			);
			const live = await tx.doc(LiveDoc, root.id);
			live.compactions ??= [];
			live.compactions.push({ taskId: id, trigger: "threshold", blocking: true, attempt: 1 });
			progress.compaction = id;
			return id;
		}, context);
		await harness.waitForTask(id, context);
	}

	return defineExtension({ name: "automatic-maintenance", hooks: [hook(GenerationTask, { afterRun })] });
}
