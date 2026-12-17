import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, defineTool } from "@earendil-works/pi-durable";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { type DeviceMemory, RoutineFailure } from "../prompt/memory.ts";
import type { MasonExtension, ServiceEvent, Source } from "./events.ts";

type Routine = { name: string; everySeconds: number; next: number };
const MS_PER_SECOND = 1_000;
const DAY_MS = 24 * 60 * 60 * MS_PER_SECOND;
const MAX_ROUTINE_SECONDS = 365 * 24 * 60 * 60;
const MAX_ROUTINES = 32;
const FAILURE_BACKOFF_SECONDS = 60;
const Schedule = defineDoc<{ items: Routine[] }>({
	kind: "mason.routines",
	scope: "session",
	version: 1,
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
const setSchema = obj({
	name: str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" }),
	everySeconds: int({ minimum: 0, maximum: MAX_ROUTINE_SECONDS }),
});
const validSchedule = compile(setSchema).check;

export function createRoutines(root: () => Conversation, memory: DeviceMemory): MasonExtension {
	let wake = Promise.withResolvers<void>();
	const wakeRunner = () => {
		wake.resolve();
		wake = Promise.withResolvers<void>();
	};
	const list = defineTool({
		name: "list_routines",
		description: "List scheduled device watchers and their next due times (Unix ms).",
		parameters: obj({}),
		callers: ["model"],
		async execute(_args, _api, context) {
			const items = await root().commit(
				async (tx) => (await tx.doc(Schedule)).items.map((routine) => ({ ...routine })),
				context,
			);
			return { output: [{ type: "text", text: JSON.stringify(items) }] };
		},
	});
	const set = defineTool({
		name: "set_routine",
		description: `Schedule a Bash watcher. Write ${memory.root}/routines/<name>.sh first. Runs immediately then everySeconds (0 stops it). $1 is the scheduled Unix ms. Print nothing or one JSON event {id, kind, summary} with a stable id.`,
		parameters: setSchema,
		callers: ["model"],
		async execute(args, _api, context) {
			if (!validSchedule(args)) throw new TypeError("Invalid routine name or interval");
			if (args.everySeconds > 0) await memory.checkRoutine(args.name, context);
			const text = await root().commit(async (tx) => {
				const doc = await tx.doc(Schedule);
				doc.items = doc.items.filter((routine) => routine.name !== args.name);
				if (args.everySeconds) {
					if (doc.items.length >= MAX_ROUTINES) throw new Error(`At most ${MAX_ROUTINES} routines`);
					doc.items.push({ name: args.name, everySeconds: args.everySeconds, next: Date.now() });
				}
				return JSON.stringify(doc.items);
			}, context);
			wakeRunner();
			return { output: [{ type: "text", text }] };
		},
	});
	const source: Source = {
		name: "routines",
		async run({ signal, emit }) {
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			while (!signal.aborted) {
				const changed = wake.promise;
				const due = await root().commit(
					async (tx) => (await tx.doc(Schedule)).items.map((r) => ({ ...r })).sort((a, b) => a.next - b.next)[0],
					context,
				);
				const wait = due ? due.next - Date.now() : DAY_MS;
				if (!due || wait > 0) {
					await Promise.race([
						changed,
						delay(Math.min(wait, DAY_MS), undefined, { signal }).catch(() => undefined),
					]);
					continue;
				}
				if (signal.aborted) return;
				let outcome: ServiceEvent | RoutineFailure | undefined;
				try {
					outcome = await memory.runRoutine(due.name, due.next, context);
				} catch (error) {
					if (signal.aborted) return;
					outcome =
						error instanceof RoutineFailure
							? error
							: new RoutineFailure("unavailable", "Could not run the script");
				}
				if (signal.aborted) return;
				const failed = outcome instanceof RoutineFailure;
				if (outcome instanceof RoutineFailure) {
					console.error(`mason: routine ${due.name} failed (${outcome.reason})`);
					await emit({ id: `${due.name}:failure:${due.next}`, kind: "routine.failure", summary: outcome.summary });
				} else if (outcome) await emit({ ...outcome, id: `${due.name}:${outcome.id}` });
				await root().commit(async (tx) => {
					const item = (await tx.doc(Schedule)).items.find((r) => r.name === due.name && r.next === due.next);
					if (item)
						item.next =
							Date.now() + MS_PER_SECOND * Math.max(item.everySeconds, failed ? FAILURE_BACKOFF_SECONDS : 1);
				}, context);
			}
		},
	};
	return { name: "routines", tools: [list, set], services: [source] };
}
