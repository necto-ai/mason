import type { JsonValue } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type ConversationId,
	type ConversationView,
	defineExtension,
	type EntryRecord,
	GenerationTask,
	hook,
	type LiveRun,
	type TaskId,
	type WatchHandle,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { parser } from "@lezer/markdown";
import { exportBytes, stageFile } from "./file-device.ts";
import { FileTransferError, type fileLimits, type fileStore, uuid } from "./file-store.ts";

const unavailable = "[file unavailable]";
const pending = "[file pending]";
const literal = new Set(["InlineCode", "FencedCode", "CodeBlock", "LinkReference", "Autolink", "Image", "Escape"]);

function markers(text: string) {
	const matches = [...text.matchAll(/\[file:([^\]\r\n]*)\]/g)];
	if (!matches.length) return matches;
	const tree = parser.parse(text);
	const definitions = new Set<string>();
	const label = (from: number, to: number) => text.slice(from, to).trim().replace(/\s+/g, " ").toLowerCase();
	tree.iterate({
		enter({ node, name }) {
			if (name !== "LinkReference") return;
			const ref = node.getChild("LinkLabel")!;
			definitions.add(label(ref.from + 1, ref.to - 1));
		},
	});
	return matches.filter(({ index }) => {
		for (let node = tree.resolveInner(index, 1); node; node = node.parent!) {
			if (literal.has(node.name)) return false;
			if (node.name !== "Link") continue;
			const marks = node.getChildren("LinkMark");
			if (marks.length > 2) return false;
			const ref = node.getChild("LinkLabel");
			const key =
				ref && ref.to - ref.from > 2 ? label(ref.from + 1, ref.to - 1) : label(marks[0]!.to, marks[1]!.from);
			if (definitions.has(key)) return false;
		}
		return true;
	});
}

const inputRefs = (text: string) => markers(text).filter((match) => uuid.test(match[1]!));
const exportRefs = (text: string) => markers(text).filter((match) => match[1]!.startsWith("out/"));
function substitute(text: string, refs: RegExpExecArray[], replace: (ref: string) => string) {
	let result = "";
	let start = 0;
	for (const ref of refs) {
		result += text.slice(start, ref.index) + replace(ref[1]!);
		start = ref.index + ref[0].length;
	}
	return result + text.slice(start);
}

function answerText(entry: EntryRecord) {
	const message = entry.model?.[0];
	if (
		AssistantEntry.is(entry) &&
		message?.role === "assistant" &&
		!(message.stopReason === "toolUse" && message.content.some((part) => part.type === "toolCall"))
	)
		return message;
}

export function fileTransfer(
	store: ReturnType<typeof fileStore>,
	limits: ReturnType<typeof fileLimits>,
	env: ExecutionEnv,
	isRoot: (id: ConversationId) => boolean,
) {
	let freshTask: TaskId | undefined;
	const hooks = hook(GenerationTask, {
		async beforeRequest({ messages }, api, context) {
			if (!isRoot(api.conversationId)) return;
			const staged = new Map<string, string>();
			async function stage(text: string) {
				const refs = inputRefs(text);
				for (const [, id] of refs) {
					if (staged.has(id!)) continue;
					try {
						staged.set(
							id!,
							store.isLinked(id!) ? `[file:${id}]` : await stageFile(env, store.read(id!), context),
						);
					} catch {
						staged.set(id!, unavailable);
					}
				}
				return substitute(text, refs, (id) => staged.get(id)!);
			}
			const request = [];
			for (const message of messages)
				request.push(
					message.role === "user" && typeof message.content === "string"
						? { ...message, content: await stage(message.content) }
						: message,
				);
			return { messages: request };
		},
		onYield(_answer, api) {
			if (isRoot(api.conversationId)) freshTask = api.taskId;
			return undefined;
		},
		async afterRun(run, api, context) {
			if (!isRoot(api.conversationId) || run.reason !== "answer" || store.resolution(run.answer)) return;
			const entry = await api.entry(run.answer, context);
			const answer = entry && answerText(entry);
			const paths = new Set(
				answer?.content.flatMap((part) =>
					part.type === "text" ? exportRefs(part.text).map((ref) => ref[1]!) : [],
				),
			);
			if (!paths.size) return;
			let remaining = limits.maxMessageBytes;
			const snapshots = new Map<string, Uint8Array | undefined>();
			for (const path of paths) {
				// A recovered answer has no in-process yield; never read its current files.
				const bytes =
					freshTask !== api.taskId || snapshots.size >= limits.maxMessageFiles
						? undefined
						: await exportBytes(env, path, Math.min(limits.maxFileBytes, remaining), context).catch(
								() => undefined,
							);
				remaining -= bytes?.length ?? 0;
				snapshots.set(path, bytes);
			}
			return store.finish(run.answer, snapshots);
		},
	});

	function project(entry: EntryRecord, run?: LiveRun) {
		const answer = answerText(entry);
		if (!answer) return entry;
		const resolved = store.resolution(entry.id);
		const waiting = run?.afterRun && run.taskId === entry.byTaskId;
		if (resolved === undefined && !waiting) return entry;
		const replace = (path: string) => {
			const id = resolved?.[path];
			return id ? `[file:${id}]` : resolved || !waiting ? unavailable : pending;
		};
		const content = answer.content.map((part) =>
			part.type === "text" ? { ...part, text: substitute(part.text, exportRefs(part.text), replace) } : part,
		);
		return { ...entry, model: [{ ...answer, content }] };
	}

	return {
		extension: defineExtension({ name: "file-transfer", hooks: [hooks] }),
		validate(text: string, context: Context) {
			context.abortSignal?.throwIfAborted();
			const ids = new Set(inputRefs(text).map((ref) => ref[1]!));
			if (ids.size > limits.maxMessageFiles) throw new FileTransferError("limit", "Too many files in one message");
			let size = 0;
			const snapshots = [...ids].filter((id) => !store.isLinked(id));
			for (const id of snapshots) {
				const { size: bytes } = store.info(id);
				if (bytes > limits.maxFileBytes)
					throw new FileTransferError("limit", "Attachment exceeds the per-file limit");
				size += bytes;
			}
			if (size > limits.maxMessageBytes)
				throw new FileTransferError("limit", "Attachments exceed the message byte limit");
			for (const id of snapshots) store.read(id);
		},
		project,
		reserve(entry: EntryRecord) {
			if (answerText(entry)?.content.some((p) => p.type === "text" && p.text.includes("[file:out/")))
				store.reserve(entry.id);
		},
		watch(watch: WatchHandle<ConversationView>): WatchHandle<ConversationView> {
			const view = (raw: ConversationView) => {
				const run = raw.docs["pi.live"]?.run as LiveRun | undefined;
				const entries = raw.entries.map((entry) => project(entry, run));
				return entries.every((entry, i) => entry === raw.entries[i]) ? raw : { ...raw, entries };
			};
			let value = view(watch.value);
			return {
				get value() {
					return value;
				},
				closed: watch.closed,
				stop: () => watch.stop(),
				start: (listener) =>
					watch.start(async (call, context) => {
						if (call.kind === "failed") return listener(call, context);
						value = view(call.value);
						return listener({ ...call, value, ops: [["r", value as unknown as JsonValue]] }, context);
					}),
			};
		},
	};
}
