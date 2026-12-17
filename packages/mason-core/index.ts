import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	type Conversation,
	type ConversationId,
	type ConversationView,
	configure,
	createRegistry,
	type EntryRecord,
	Harness,
	type InboxState,
	LiveDoc,
	MemoryStorage,
	type Submission,
	type TaskId,
	type UsageState,
	type WatchHandle,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { delegateExtension } from "./src/agent/delegate.ts";
import { createDreaming, dreamTurnLimit, type MasonLiveState } from "./src/agent/dreaming.ts";
import {
	automaticMaintenance,
	type MaintenanceOptions,
	maintenanceLimits,
	maintenancePolicy,
} from "./src/agent/maintenance.ts";
import { conversationExtensions, createConversationSetup, declaresSoleModelTool } from "./src/agent/setup.ts";
import { defaultHome, ensureHome, home as homePaths } from "./src/config/home.ts";
import {
	connectModels,
	ensureCatalog,
	type FauxStep,
	fauxModels,
	type ModelSettings,
	modelSettings,
	openModelRuntime,
} from "./src/config/models.ts";
import { extensionFiles } from "./src/config/settings.ts";
import { localDevice, type SshDeviceOptions, sshDevice } from "./src/device/device.ts";
import { type FileOptions, fileLimits, fileStore } from "./src/files/file-store.ts";
import { fileTransfer } from "./src/files/file-transfer.ts";
import { type EventFilterOptions, openEventFilter } from "./src/proactive/event-filter.ts";
import { type MasonExtension, sourceName, startEvents } from "./src/proactive/events.ts";
import { management } from "./src/proactive/routines.ts";
import { deviceMemory } from "./src/prompt/memory.ts";
import { DEFAULT_SOUL, promptExtension } from "./src/prompt/prompt.ts";
import { deviceTools, type McpTools, mcpExtension } from "./src/tools/tools.ts";

export type { Context } from "@earendil-works/chord/context";
export type {
	ConversationId,
	ConversationView,
	EntryRecord,
	InboxState,
	SettledSubmissionRecord,
	Submission,
	UsageState,
	WatchCall,
	WatchEnd,
	WatchHandle,
} from "@earendil-works/pi-durable";
export { AssistantEntry, ResetEntry, SystemEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
export type { MasonLiveState as LiveState } from "./src/agent/dreaming.ts";
export type { FauxStep, ModelSettings } from "./src/config/models.ts";
export { loadHomeConfig } from "./src/config/settings.ts";
export type { SshDeviceOptions } from "./src/device/device.ts";
export type { FileInfo, FileLink, FileOptions, FileReference, FileUpload, StoredFile } from "./src/files/file-store.ts";
export { FileTransferError } from "./src/files/file-store.ts";
export type { EventFilterOptions } from "./src/proactive/event-filter.ts";
export type { MasonExtension, ServiceEvent } from "./src/proactive/events.ts";
export { serveMason } from "./src/tools/mcp.ts";

export interface AgentOptions {
	readonly home?: string;
	readonly name?: string;
	readonly model?: Partial<ModelSettings>;
	readonly soul?: string;
	readonly faux?: boolean | readonly FauxStep[];
	/** Set false to disable automatic dreaming without disabling compaction. */
	readonly dreaming?: boolean;
	/** Maximum model turns per dream. Defaults to 20. */
	readonly dreamMaxTurns?: number;
	readonly maintenance?: MaintenanceOptions;
	readonly files?: FileOptions;
	readonly ssh?: SshDeviceOptions;
	readonly storage?: "sqlite" | "memory";
	readonly extensions?: readonly MasonExtension[];
	readonly eventFilter?: EventFilterOptions;
	/** Connected clients, owned by the caller. */
	readonly mcp?: Readonly<Record<string, McpTools>>;
	/** Allow the agent to schedule scripts on its execution device. Off by default. */
	readonly routines?: boolean;
}

export type AgentView = ConversationView & {
	readonly docs: {
		readonly "pi.live"?: MasonLiveState;
		readonly "pi.inbox"?: InboxState;
		readonly "pi.usage"?: UsageState;
	};
};

export interface Agent {
	readonly id: ConversationId;
	readonly conversation: Conversation;
	readonly harness: Harness;
	readonly mcp?: McpTools;
	readonly eventJournal?: Pick<Conversation, "entries">;
	readonly files: Pick<ReturnType<typeof fileStore>, "put" | "get" | "link" | "resolve">;
	/** Admit input without waiting: steer at the next tool or final boundary, or follow up after the run. */
	submit(text: string, mode: "followUp" | "steer", context?: Context): Promise<Submission>;
	entries(limit?: number, context?: Context): Promise<readonly EntryRecord[]>;
	compact(context?: Context): Promise<TaskId>;
	dream(context?: Context): Promise<TaskId>;
	watch(context?: Context): Promise<WatchHandle<AgentView>>;
	close(context?: Context): Promise<void>;
}

const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_ENTRIES_LIMIT = 50;

export async function createAgent(options: AgentOptions = {}): Promise<{ agent: Agent; settings: ModelSettings }> {
	const settings = modelSettings(options.model);
	const limits = maintenanceLimits(options.maintenance);
	const maxTurns = dreamTurnLimit(options.dreamMaxTurns);
	const transferLimits = fileLimits(options.files);
	const paths = homePaths(options.home ?? defaultHome(options.name));
	const device = options.ssh === undefined ? localDevice(paths.workspaceDir) : sshDevice(options.ssh);
	const memory = deviceMemory(device.env, options.ssh ? "agent" : "..");
	await ensureHome(paths, options.soul ?? DEFAULT_SOUL, options.ssh === undefined);
	await ensureCatalog(paths);

	const live = options.faux === undefined || options.faux === false ? await connectModels(settings, paths) : undefined;
	const { models, ref } = live ?? fauxModels(typeof options.faux === "object" ? options.faux : undefined);
	const filter =
		options.eventFilter === undefined
			? undefined
			: await openEventFilter(memory, live?.models ?? (await openModelRuntime(paths)), options.eventFilter);
	const sources = options.extensions?.flatMap((extension) => extension.services ?? []) ?? [];
	const manager = management(() => root, memory, options.routines === true, filter);
	if (manager?.source) sources.push(manager.source);
	if (options.mcp && Object.hasOwn(options.mcp, "mason")) throw new Error("MCP name mason is reserved");
	if (
		sources.some(({ name }) => !sourceName.test(name)) ||
		new Set(sources.map(({ name }) => name)).size !== sources.length
	)
		throw new TypeError("Service source names must be unique and use lowercase letters, numbers, or ._-");
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)
		throw new RangeError("The configured model must declare a positive context window");
	const { softTokens, compaction } = maintenancePolicy(limits, model.contextWindow);
	const registry = createRegistry();
	const runtime = () => ({ root, harness });
	const keepsLoadedTools = options.extensions?.some(declaresSoleModelTool) ?? false;
	const setup = createConversationSetup(ref, device.env.cwd, settings.thinking, keepsLoadedTools);
	const dreams = createDreaming({ memory, maxTurns, runtime, setup });
	const mcpClients = { ...options.mcp, ...(manager && { mason: manager.mcp }) };
	const mcp = await mcpExtension(mcpClients);
	const files = fileStore(join(paths.dataDir, "files.sqlite"), transferLimits, options.storage === "memory");
	const transfer = fileTransfer(files, transferLimits, device.env, (id) => id === root.id);
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES });
	const codemode = createCodemodeExtension({
		sandbox,
		models: false,
		namespaces: Object.keys(mcpClients)
			.sort()
			.map((name) => ({ name: `mcp__${name}`, prefix: `mcp__${name}__` })),
	});
	const extensions = [
		transfer.extension,
		codemode,
		deviceTools,
		mcp,
		...conversationExtensions([...(options.extensions ?? []), delegateExtension(setup)]),
		dreams.extension,
		promptExtension(paths, memory, runtime),
		automaticMaintenance(runtime, options.dreaming === false ? undefined : dreams.task, softTokens),
	];
	const disk = new Map<string, string>();
	for (const extension of options.extensions ?? []) {
		const file = extensionFiles.get(extension);
		if (file !== undefined) disk.set(extension.name, file);
	}
	try {
		for (const extension of extensions) {
			const file = disk.get(extension.name);
			try {
				if (file !== undefined && registry.snapshot().extension(extension.name) !== undefined)
					throw new Error(`Duplicate extension "${extension.name}"`);
				registry.install(extension);
			} catch (cause) {
				if (file === undefined) throw cause;
				throw new Error(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
			}
		}
	} catch (error) {
		files.close();
		device.close();
		await sandbox.close();
		throw error;
	}
	const storage =
		options.storage === "memory"
			? new MemoryStorage()
			: await openNodeSqliteStorage(join(paths.dataDir, "agent.sqlite"));

	const harness: Harness = await Harness.open(
		storage,
		{
			models,
			registry,
			env: async () => device.env,
			settings: { extensions, compaction },
			onReport: (report) => {
				const message = report.error instanceof Error ? report.error.message : String(report.error);
				console.error(`mason: ${report.kind}: ${message}`);
			},
		},
		BACKGROUND_CONTEXT,
	);

	const root = await harness.root(BACKGROUND_CONTEXT, { agent: setup() });
	await root.commit((tx) => configure(tx, root.id, setup()), BACKGROUND_CONTEXT);
	// Capture completed answers even if their afterRun hook never executes.
	harness.observeCommits({
		advance({ changes }) {
			for (const c of changes)
				if (
					c.type === "entry" &&
					c.value.conversationId === root.id &&
					changes.some(
						(s) => s.type === "submission" && s.value.status === "done" && s.value.answer === c.value.id,
					)
				)
					transfer.reserve(c.value);
		},
		end() {},
	});
	harness.resume();
	const services = sources.length ? await startEvents(harness, root, sources, memory, filter) : undefined;
	const agent: Agent = {
		id: root.id,
		conversation: root,
		harness,
		eventJournal: services?.journal,
		mcp: manager?.mcp,
		files: { put: files.put, get: files.get, link: files.link, resolve: files.resolve },
		async submit(text, mode, context = BACKGROUND_CONTEXT) {
			if (mode !== "followUp" && mode !== "steer") throw new TypeError("Expected submission mode followUp or steer");
			transfer.validate(text, context);
			return root.submit({ type: "input", content: text, requestId: randomUUID(), whenBusy: mode }, context);
		},
		async entries(limit = DEFAULT_ENTRIES_LIMIT, context = BACKGROUND_CONTEXT) {
			const { items } = await root.entries({ order: "ascending" }, limit, undefined, context);
			const run = (await harness.snapshot(LiveDoc, root.id, context))?.run;
			return items.map((entry) => transfer.project(entry, run));
		},
		compact(context = BACKGROUND_CONTEXT) {
			return root.compact(undefined, context);
		},
		dream(context = BACKGROUND_CONTEXT) {
			return dreams.request(context);
		},
		async watch(context = BACKGROUND_CONTEXT) {
			return transfer.watch(await root.watch(context));
		},
		async close(context = BACKGROUND_CONTEXT) {
			await services?.close();
			try {
				await harness.close(context);
			} finally {
				files.close();
				device.close();
				await sandbox.close();
			}
		},
	};
	return { agent, settings };
}
