import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type Conversation, defineDoc } from "@earendil-works/pi-durable";
import type { Tool } from "@earendil-works/pi-mcp";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { type DeviceMemory, RoutineFailure } from "../prompt/memory.ts";
import type { McpTools } from "../tools/tools.ts";
import type { EventFilter } from "./event-filter.ts";
import type { ServiceEvent, Source } from "./events.ts";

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

export function management(root: () => Conversation, memory: DeviceMemory, routines: boolean, filter?: EventFilter) {
	if (!routines && !filter) return;
	const tools: Tool[] = [];
	if (routines)
		tools.push(
			{
				name: "list_routines",
				description: "List scheduled device watchers and their next due times (Unix ms).",
				inputSchema: obj({}),
			},
			{
				name: "set_routine",
				description: `Schedule a Bash watcher. Write ${memory.root}/routines/<name>.sh first. Runs immediately then everySeconds (0 stops it). $1 is the scheduled Unix ms. Print nothing or one JSON event {id, kind, summary} with a stable id.`,
				inputSchema: setSchema,
			},
		);
	if (filter)
		tools.push({
			name: "test_event_filter",
			description: `Test candidate ${memory.root}/event-filter.txt rules with the configured classifier. Returns log, wake or bypassed without routing or saving.`,
			inputSchema: obj({
				prompt: str(),
				event: obj({ id: str(), kind: str(), summary: str(), source: str(), at: int({ description: "Unix ms" }) }),
			}),
		});
	let interrupt: AbortController | undefined;
	const source: Source = {
		name: "routines",
		async run({ signal, emit }) {
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			while (!signal.aborted) {
				interrupt = new AbortController();
				const due = await root().commit(
					async (tx) => (await tx.doc(Schedule)).items.map((r) => ({ ...r })).sort((a, b) => a.next - b.next)[0],
					context,
				);
				const wait = due ? due.next - Date.now() : DAY_MS;
				if (!due || wait > 0) {
					await delay(Math.min(wait, DAY_MS), undefined, {
						signal: AbortSignal.any([signal, interrupt.signal]),
					}).catch(() => {});
					continue;
				}
				if (interrupt.signal.aborted) continue;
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
	const mcp: McpTools = {
		async listTools() {
			return tools;
		},
		async callTool(name, args = {}, options) {
			const context = options?.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
			if (filter && name === "test_event_filter")
				return { content: [{ type: "text", text: await filter.test(args, options?.signal) }] };
			const set = name === "set_routine" && validSchedule(args) ? args : undefined;
			if (!routines || (!set && name !== "list_routines"))
				return { isError: true, content: [{ type: "text", text: "Unknown tool or invalid routine" }] };
			if (set?.everySeconds) await memory.checkRoutine(set.name, context);
			const text = await root().commit(async (tx) => {
				const doc = await tx.doc(Schedule);
				if (set) {
					doc.items = doc.items.filter((r) => r.name !== set.name);
					if (set.everySeconds) {
						if (doc.items.length >= MAX_ROUTINES) throw new Error(`At most ${MAX_ROUTINES} routines`);
						doc.items.push({ name: set.name, everySeconds: set.everySeconds, next: Date.now() });
					}
				}
				return JSON.stringify(doc.items);
			}, context);
			if (set) interrupt?.abort();
			return { content: [{ type: "text", text }] };
		},
	};
	return { mcp, source: routines ? source : undefined };
}
