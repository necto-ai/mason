import type { Context } from "@earendil-works/chord/context";
import { type Conversation, defineDocFamily, type SubmissionId } from "@earendil-works/pi-durable";
import { digest, type FileInfo } from "./file-store.ts";

/** Input of one deliberate send under a caller-minted intent ID. */
export interface SendIntent {
	/** Caller-minted, reused unchanged by an explicit retry. */
	readonly intentId: string;
	readonly text: string;
	readonly mode: "followUp" | "steer";
	/** Canonical FileInfo for each distinct active file marker, in order of first appearance. */
	readonly attachments?: readonly FileInfo[];
}

/** Durable admission identity and historical file refs; not a guarantee of execution or staging. */
export interface SendReceipt {
	readonly submissionId: SubmissionId;
	readonly attachments: readonly FileInfo[];
	readonly replayed: boolean;
}

/** The intent ID is already bound to a different text, mode, or attachment payload. */
export class SendConflictError extends Error {
	readonly code = "send_conflict";
	constructor(intentId: string) {
		super(`Send intent ${intentId} is already bound to a different payload`);
		this.name = "SendConflictError";
	}
}

type Attachment = { id: string; name: string; mediaType: string; size: number };
type IntentRecord = {
	found: boolean;
	fingerprint: string;
	submissionId: number;
	attachments: Attachment[];
};

const SendIntents = defineDocFamily<IntentRecord, null>({
	scope: "session",
	family: true,
	kind: "mason.send-intent",
	version: 1,
	initial: () => ({ found: false, fingerprint: "", submissionId: 0, attachments: [] }),
	checkpointWhen: () => true,
});

const control = /[\p{Cc}]/u;

function snapshot({ intentId, text, mode, attachments }: SendIntent) {
	if (typeof intentId !== "string" || !intentId.trim() || intentId.length > 512 || control.test(intentId))
		throw new TypeError("Send intent IDs must be 1–512 characters without controls");
	if (typeof text !== "string") throw new TypeError("Send intent text must be a string");
	if (mode !== "followUp" && mode !== "steer") throw new TypeError("Expected submission mode followUp or steer");
	if (attachments !== undefined && !Array.isArray(attachments))
		throw new TypeError("Send intent attachments must be an array");
	const seen = new Set<string>();
	const requested: Attachment[] = [];
	for (const file of attachments ?? []) {
		if (!file) throw new TypeError("An attachment must be a stored file");
		const { id, name, mediaType, size } = file;
		if (
			typeof id !== "string" ||
			typeof name !== "string" ||
			typeof mediaType !== "string" ||
			!Number.isSafeInteger(size) ||
			size < 0
		)
			throw new TypeError("An attachment must be a stored file");
		if (seen.has(id)) throw new TypeError("An attachment is repeated in one send");
		seen.add(id);
		requested.push({ id, name, mediaType, size });
	}
	return { intentId, text, mode, requested };
}

const refs = (attachments: readonly FileInfo[]): Attachment[] =>
	attachments.map(({ id, name, mediaType, size }) => ({ id, name, mediaType, size }));

// File IDs identify immutable snapshots. Live bytes are checked only on first admission.
function fingerprint(text: string, mode: SendIntent["mode"], attachments: readonly FileInfo[]) {
	return digest(
		Buffer.from(
			JSON.stringify([text, mode, attachments.map(({ id, name, mediaType, size }) => [id, name, mediaType, size])]),
		),
	);
}

function sameAttachments(left: readonly FileInfo[], right: readonly FileInfo[]) {
	return (
		left.length === right.length &&
		left.every(({ id, name, mediaType, size }, i) => {
			const file = right[i]!;
			return id === file.id && name === file.name && mediaType === file.mediaType && size === file.size;
		})
	);
}

/**
 * Admit input under `intent.intentId`, or return the receipt of the identical earlier admission. The fingerprint and
 * the admission share one durable commit; an ID used with another payload is refused.
 */
export async function sendIntent(
	conversation: Conversation,
	validateFiles: (text: string, context: Context) => Attachment[],
	intent: SendIntent,
	context: Context,
): Promise<SendReceipt> {
	const { intentId, text, mode, requested } = snapshot(intent);
	const requestId = `mason.send:${intentId}`;
	const payload = fingerprint(text, mode, requested);
	return conversation.commit(async (tx) => {
		const record = await tx.doc(SendIntents, `${conversation.id}:${intentId}`, null);
		const existing = await tx.submissionByRequest(conversation.id, requestId);
		if (record.found || existing !== undefined) {
			if (!record.found || existing?.type !== "input" || record.submissionId !== existing.id)
				throw new Error("Send intent record does not match its submission");
			if (record.fingerprint !== payload) throw new SendConflictError(intentId);
			if (!sameAttachments(requested, record.attachments))
				throw new Error("Send intent receipt does not match its fingerprint");
			return { submissionId: existing.id, attachments: refs(record.attachments), replayed: true };
		}
		const attachments = validateFiles(text, context);
		if (!sameAttachments(requested, attachments))
			throw new TypeError("Send attachments must match the stored files referenced by the message in order");
		const submissionId = await conversation.submit(tx, { type: "input", content: text, requestId, whenBusy: mode });
		record.found = true;
		record.fingerprint = payload;
		record.submissionId = submissionId;
		record.attachments = attachments;
		return { submissionId, attachments: refs(attachments), replayed: false };
	}, context);
}
