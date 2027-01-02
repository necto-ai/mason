import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import * as Pi from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { conversationExtensions, createConversationSetup, declaresSoleModelTool } from "./src/agent/setup.ts";
import type { ComputerOptions } from "./src/computer/session.ts";
import { defaultHome, ensureHome, home as homePaths } from "./src/config/home.ts";
import * as Models from "./src/config/models.ts";
import { extensionFiles } from "./src/config/settings.ts";
import { localDevice, type SshDeviceOptions, sshDevice } from "./src/device/device.ts";
import { type MasonExtension, sourceName, startEvents } from "./src/proactive/events.ts";
import { inbox } from "./src/proactive/inbox.ts";
import { createRoutines } from "./src/proactive/routines.ts";
import { compactionFlush } from "./src/prompt/flush.ts";
import { deviceMemory } from "./src/prompt/memory.ts";
import { DEFAULT_SOUL, promptExtension } from "./src/prompt/prompt.ts";
import type { SkillAccess } from "./src/skills/library.ts";
import { bindSkillLibrary, skillTools } from "./src/skills/tools.ts";
import { deviceTools, type McpTools, mcpExtension } from "./src/tools/tools.ts";

export type { Context } from "@earendil-works/chord/context";
export type {
	ConversationId,
	ConversationView,
	EntryRecord,
	InboxState,
	LiveState,
	SettledSubmissionRecord,
	Submission,
	UsageState,
	WatchCall,
	WatchEnd,
	WatchHandle,
} from "@earendil-works/pi-durable";
export { AssistantEntry, ResetEntry, SystemEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
export type { FauxStep, ModelSettings } from "./src/config/models.ts";
export { loadHomeConfig } from "./src/config/settings.ts";
export type { SshDeviceOptions } from "./src/device/device.ts";
export type { MasonExtension, ServiceEvent } from "./src/proactive/events.ts";
export {
	openSkillLibrary,
	type SkillAccess,
	SkillConflictError,
	type SkillHeader,
	type SkillLibrary,
	type SkillProposal,
	type SkillRevision,
} from "./src/skills/library.ts";
export { SkillProposalEntry } from "./src/skills/tools.ts";
export { serveMason } from "./src/tools/mcp.ts";

export interface AgentOptions {
	readonly home?: string;
	readonly name?: string;
	readonly model?: Partial<Models.ModelSettings>;
	readonly soul?: string;
	readonly faux?: boolean | readonly Models.FauxStep[];
	readonly ssh?: SshDeviceOptions;
	readonly computer?: ComputerOptions & {
		readonly cdp: number;
		readonly guard?: <T>(action: () => Promise<T>) => Promise<T>;
	};
	readonly storage?: "sqlite" | "memory";
	readonly extensions?: readonly MasonExtension[];

	/** Deployment-specific guidance placed in the prompt's fixed deployment-instructions block. */
	readonly instructions?: string;
	/** Connected clients, owned by the caller. */
	readonly mcp?: Readonly<Record<string, McpTools>>;
	/** Allow the agent to schedule scripts on its execution device. Off by default. */
	readonly routines?: boolean;
	readonly inbox?: boolean;
	/** Optional access to a host-owned library. The caller opens and closes it. */
	readonly sharedSkills?: SkillAccess;
}

export type AgentView = Pi.ConversationView & {
	readonly docs: {
		readonly "pi.live"?: Pi.LiveState;
		readonly "pi.inbox"?: Pi.InboxState;
		readonly "pi.usage"?: Pi.UsageState;
	};
};

export interface Agent {
	readonly id: Pi.ConversationId;
	readonly conversation: Pi.Conversation;
	readonly harness: Pi.Harness;
	readonly eventJournal?: Pick<Pi.Conversation, "entries">;
	/** Admit input without waiting: steer at the next tool or final boundary, or follow up after the run. */
	submit(text: string, mode: "followUp" | "steer", context?: Context): Promise<Pi.Submission>;
	entries(limit?: number, context?: Context): Promise<readonly Pi.EntryRecord[]>;
	compact(context?: Context): Promise<Pi.TaskId>;
	watch(context?: Context): Promise<Pi.WatchHandle<AgentView>>;
	close(context?: Context): Promise<void>;
}

const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_ENTRIES_LIMIT = 50;

export async function createAgent(
	options: AgentOptions = {},
): Promise<{ agent: Agent; settings: Models.ModelSettings }> {
	return openAgent(options);
}

async function openAgent(
	options: AgentOptions,
	helper?: { tools: readonly Pi.ToolRegistration[]; instructions: string },
) {
	const { sharedSkills, computer, extensions: plugins = [] } = options;
	const guard = computer?.guard;
	if (computer && !computer.cdp) throw new TypeError("Computer requires CDP");
	const builtins = deviceTools(computer);
	const settings = Models.modelSettings(options.model);
	const paths = homePaths(options.home ?? defaultHome(options.name));
	const device = options.ssh === undefined ? localDevice(paths.workspaceDir) : sshDevice(options.ssh);
	const memory = deviceMemory(device.env, options.ssh ? "agent" : "..", sharedSkills, options.inbox === true);
	await ensureHome(paths, options.soul ?? DEFAULT_SOUL, options.ssh === undefined);
	await Models.ensureCatalog(paths);

	const live =
		options.faux === undefined || options.faux === false ? await Models.connectModels(settings, paths) : undefined;
	const { models, ref } = live ?? Models.fauxModels(typeof options.faux === "object" ? options.faux : undefined);
	const routineExtension = options.routines === true ? createRoutines(() => root, memory) : undefined;
	const sources = [
		...(options.inbox === true ? [inbox(device.env, memory)] : []),
		...plugins.flatMap((extension) => extension.services ?? []),
		...(routineExtension?.services ?? []),
	];
	if (
		sources.some(({ name }) => !sourceName.test(name)) ||
		new Set(sources.map(({ name }) => name)).size !== sources.length
	)
		throw new TypeError("Service source names must be unique and use lowercase letters, numbers, or ._-");
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)
		throw new RangeError("The configured model must declare a positive context window");
	const registry = Pi.createRegistry();
	if (options.instructions !== undefined && typeof options.instructions !== "string")
		throw new TypeError("instructions must be a string");
	const keepsLoadedTools = plugins.some(declaresSoleModelTool);
	const setup = createConversationSetup(ref, device.env.cwd, settings.thinking, keepsLoadedTools);
	const mcpClients = { ...options.mcp };
	const mcp = await mcpExtension(mcpClients);
	const sandbox = helper ? undefined : new CodemodeSandbox({ memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES });
	const extensions = helper
		? [Pi.defineExtension({ name: "helper", tools: helper.tools })]
		: [
				createCodemodeExtension({
					sandbox: sandbox!,
					models: false,
					namespaces: Object.keys(mcpClients)
						.sort()
						.map((name) => ({ name: `mcp__${name}`, prefix: `mcp__${name}__` })),
				}),
				builtins,
				mcp,
				...(routineExtension ? [routineExtension] : []),
				...(sharedSkills ? [skillTools(sharedSkills)] : []),
				...conversationExtensions(plugins),
				promptExtension(paths, {
					memory,
					root: () => root,
					cwd: device.env.cwd,
					capabilities: { computer: !!computer, routines: options.routines },
					instructions: options.instructions,
				}),
				compactionFlush({ memory, models, ref, runtime: () => ({ root, harness }) }),
			].map((extension) => {
				const { sections: _sections, ...rest } = extension as typeof extension & { sections?: unknown };
				if (!guard || !rest.tools) return rest;
				const tools: Pi.ToolRegistration[] = rest.tools.map((tool: Pi.ToolRegistration) => ({
					...tool,
					execute: (...args) => guard(() => tool.execute(...args)),
				}));
				return { ...rest, tools };
			});
	const disk = new Map(plugins.map((plugin) => [plugin.name, extensionFiles.get(plugin)]));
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
		device.close();
		await sandbox?.close();
		throw error;
	}
	const storage =
		options.storage === "memory"
			? new Pi.MemoryStorage()
			: await openNodeSqliteStorage(join(paths.dataDir, "agent.sqlite"));

	const harness: Pi.Harness = await Pi.Harness.open(
		storage,
		{
			models,
			registry,
			env: async () => device.env,
			settings: { extensions },
			onReport: (report) => {
				const message = report.error instanceof Error ? report.error.message : String(report.error);
				console.error(`mason: ${report.kind}: ${message}`);
			},
		},
		BACKGROUND_CONTEXT,
	);

	const initial = setup(helper && { ...helper, modelTools: helper.tools, maxTurns: 20 });
	const root = await harness.root(BACKGROUND_CONTEXT, { agent: initial });
	async function shutdown(context: Context) {
		try {
			await harness.close(context);
		} finally {
			device.close();
			await sandbox?.close();
		}
	}
	try {
		await root.commit(async (tx) => {
			if (sharedSkills) await bindSkillLibrary(tx, sharedSkills);
			return Pi.configure(tx, root.id, initial);
		}, BACKGROUND_CONTEXT);
	} catch (error) {
		await shutdown(BACKGROUND_CONTEXT);
		throw error;
	}
	harness.resume();
	const services = await startEvents(harness, root, sources);
	const agent: Agent = {
		id: root.id,
		conversation: root,
		harness,
		eventJournal: services?.journal,
		async submit(text, mode, context = BACKGROUND_CONTEXT) {
			if (mode !== "followUp" && mode !== "steer") throw new TypeError("Expected submission mode followUp or steer");
			return root.submit({ type: "input", content: text, requestId: randomUUID(), whenBusy: mode }, context);
		},
		async entries(limit = DEFAULT_ENTRIES_LIMIT, context = BACKGROUND_CONTEXT) {
			return (await root.entries({ order: "ascending" }, limit, undefined, context)).items;
		},
		compact(context = BACKGROUND_CONTEXT) {
			return root.compact(undefined, context);
		},
		watch(context = BACKGROUND_CONTEXT) {
			return root.watch(context);
		},
		async close(context = BACKGROUND_CONTEXT) {
			await services?.close();
			await shutdown(context);
		},
	};
	return { agent, settings };
}

export { type ComputerOptions, createComputerSession } from "./src/computer/session.ts";
export { desktop as formatDesktopSnapshot } from "./src/computer/snapshot.ts";

// One fresh, in-memory conversation. A helper never resumes an earlier authorization.
export async function createHelper(
	options: Pick<AgentOptions, "home" | "model" | "faux">,
	tools: readonly Pi.ToolRegistration[],
	instructions: string,
) {
	if (tools.some((t) => t.callers && !t.callers.includes("model")))
		throw new TypeError("Helper tools must allow direct model calls");
	const { home, model, faux } = options;
	if (typeof instructions !== "string") throw new TypeError("Expected helper instructions");
	const { agent } = await openAgent(
		{ home, model, faux, storage: "memory" },
		{
			tools: tools.map(({ deferred: _deferred, ...tool }) => ({ ...tool, callers: ["model"] as const })),
			instructions,
		},
	);
	try {
		const active = await agent.conversation.agent(BACKGROUND_CONTEXT);
		if (
			active.callable.length ||
			active.deferred.length ||
			active.tools.length !== tools.length ||
			tools.some((tool, i) => active.tools[i]?.name !== tool.name)
		)
			throw new Error("Unexpected helper tool scope");
		return agent;
	} catch (error) {
		await agent.close();
		throw error;
	}
}
