import type { Context } from "@earendil-works/chord/context";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	CompactionTask,
	type Conversation,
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
import type { createDreaming } from "./dreaming.ts";

const defaults = {
	softUsedTokens: 250_000,
	hardUsedTokens: 300_000,
	softRemainingTokens: 32_000,
	hardRemainingTokens: 16_000,
	keepRecentTokens: 20_000,
};

export type MaintenanceOptions = Partial<typeof defaults>;

export function maintenanceLimits(options: MaintenanceOptions = {}) {
	const limits = { ...defaults, ...options };
	for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0)
			throw new RangeError(`${key} must be a positive integer`);
	}
	if (limits.softUsedTokens >= limits.hardUsedTokens || limits.softRemainingTokens <= limits.hardRemainingTokens)
		throw new RangeError("Soft maintenance limits must trigger before hard limits");
	return limits;
}

export function maintenancePolicy(limits: ReturnType<typeof maintenanceLimits>, contextWindow: number) {
	return {
		softTokens: Math.min(limits.softUsedTokens, contextWindow - limits.softRemainingTokens),
		compaction: {
			backgroundTokens: 0,
			reserveTokens: Math.max(limits.hardRemainingTokens, contextWindow - limits.hardUsedTokens),
			keepRecentTokens: limits.keepRecentTokens,
		},
	};
}

const Progress = defineDoc<{ compaction?: TaskId; revision?: TaskId }>({
	kind: "mason.revision-progress",
	version: 1,
	scope: "task",
	initial: () => ({}),
	checkpointWhen: () => true,
});

export function automaticMaintenance(
	getRoot: () => { root: Conversation; harness: Harness },
	task: ReturnType<typeof createDreaming>["task"] | undefined,
	softTokens: number,
) {
	// shortcut: afterRun holds the final boundary for both queue modes, until pi-durable can drain steers separately.
	async function afterRun({ answer }: RunSummary, api: HookApi, context: Context): Promise<undefined> {
		const { root, harness } = getRoot();
		if (api.conversationId !== root.id) return;
		const message = (await api.entry(answer, context))?.model?.[0];
		if (message?.role !== "assistant" || calculateContextTokens(message.usage) < softTokens) return;
		if (task !== undefined) {
			const dream = await root.commit(async (tx) => {
				const progress = await tx.doc(Progress, api.taskId);
				progress.revision ??= await tx.createTask(task, null, { ownership: { kind: "task", taskId: api.taskId } });
				return progress.revision;
			}, context);
			await harness.waitForTask(dream, context);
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
