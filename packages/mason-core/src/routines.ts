import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Tool } from "@earendil-works/pi-mcp";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import type { EventFilter } from "./event-filter.ts";
import type { ServiceEvent, Source } from "./events.ts";
import { type DeviceMemory, RoutineFailure } from "./memory.ts";
import type { McpTools } from "./tools.ts";

type Routine = { name: string; everySeconds: number; next: number };
const Schedule = defineDoc<{ items: Routine[] }>({
	kind: "mason.routines",
	scope: "session",
	version: 1,
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
const listSchema = obj({});
const setSchema = obj({
	name: str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" }),
	everySeconds: int({ minimum: 0, maximum: 31_536_000 }),
});
const filterSchema = obj({
	prompt: str(),
	event: obj({ id: str(), kind: str(), summary: str(), source: str(), at: int({ description: "Unix ms" }) }),
});
const validSchedule = compile(setSchema).check;
const output = (text: string) => [{ type: "text" as const, text }];

export function management(root: () => Conversation, memory: DeviceMemory, routines: boolean, filter?: EventFilter) {
	if (!routines && !filter) return;
	const listDescription = "List scheduled device watchers and their next due times (Unix ms).";
	const setDescription = `Schedule a Bash watcher. Write ${memory.root}/routines/<name>.sh first. Runs immediately then everySeconds (0 stops it). $1 is the scheduled Unix ms. Print nothing or one JSON event {id, kind, summary} with a stable id.`;
	const filterDescription = `Test candidate ${memory.root}/event-filter.txt rules with the configured classifier. Returns log, wake or bypassed without routing or saving.`;
	const tools: Tool[] = [];
	if (routines)
		tools.push(
			{ name: "list_routines", description: listDescription, inputSchema: listSchema },
			{ name: "set_routine", description: setDescription, inputSchema: setSchema },
		);
	if (filter) tools.push({ name: "test_event_filter", description: filterDescription, inputSchema: filterSchema });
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
				const wait = due ? due.next - Date.now() : 86_400_000;
				if (!due || wait > 0) {
					await delay(Math.min(wait, 86_400_000), undefined, {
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
					if (item) item.next = Date.now() + 1000 * Math.max(item.everySeconds, failed ? 60 : 1);
				}, context);
			}
		},
	};
	const routine = async (
		name: string,
		args: Record<string, unknown>,
		context: Context,
	): Promise<{ text: string; isError?: true }> => {
		const set = name === "set_routine" && validSchedule(args) ? args : undefined;
		if (!routines || (!set && name !== "list_routines"))
			return { isError: true, text: "Unknown tool or invalid routine" };
		if (set?.everySeconds) await memory.checkRoutine(set.name, context);
		const text = await root().commit(async (tx) => {
			const doc = await tx.doc(Schedule);
			if (set) {
				doc.items = doc.items.filter((r) => r.name !== set.name);
				if (set.everySeconds) {
					if (doc.items.length >= 32) throw new Error("At most 32 routines");
					doc.items.push({ name: set.name, everySeconds: set.everySeconds, next: Date.now() });
				}
			}
			return JSON.stringify(doc.items);
		}, context);
		if (set) interrupt?.abort();
		return { text };
	};
	const mcp: McpTools = {
		async listTools() {
			return tools;
		},
		async callTool(name, args = {}, options) {
			const context = options?.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
			if (filter && name === "test_event_filter")
				return { content: output(await filter.test(args, options?.signal)) };
			const result = await routine(name, args, context);
			return {
				...(result.isError ? { isError: true } : {}),
				content: output(result.text),
			};
		},
	};
	const extension = defineExtension({
		name: "routines",
		tools: [
			...(routines
				? [
						defineTool({
							name: "list_routines",
							description: listDescription,
							parameters: listSchema,
							callers: ["model"],
							async execute(_args, _api, context) {
								const result = await routine("list_routines", {}, context);
								return { output: output(result.text), ...(result.isError ? { isError: true } : {}) };
							},
						}),
						defineTool({
							name: "set_routine",
							description: setDescription,
							parameters: setSchema,
							callers: ["model"],
							async execute(args, _api, context) {
								const result = await routine("set_routine", args, context);
								return { output: output(result.text), ...(result.isError ? { isError: true } : {}) };
							},
						}),
					]
				: []),
			...(filter
				? [
						defineTool({
							name: "test_event_filter",
							description: filterDescription,
							parameters: filterSchema,
							callers: ["model"],
							async execute(args, _api, context) {
								return { output: output(await filter.test(args, context.abortSignal)) };
							},
						}),
					]
				: []),
		],
	});
	return { mcp, source: routines ? source : undefined, extension };
}
