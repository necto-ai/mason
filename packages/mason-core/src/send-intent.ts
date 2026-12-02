import type { Context } from "@earendil-works/chord/context";
import { type Conversation, defineDocFamily, type SubmissionId } from "@earendil-works/pi-durable";
import { digest, type FileInfo, type fileStore } from "./file-store.ts";

/** Input of one deliberate send under a caller-minted intent ID. */
export interface SendIntent {
	/** Caller-minted, reused unchanged by an explicit retry. */
	readonly intentId: string;
	readonly text: string;
	readonly mode: "followUp" | "steer";
	/** Already stored attachments, in message order. Their bytes are fingerprinted. */
	readonly attachments?: readonly FileInfo[];
}

/** Stable receipt of one send intent. Status is read from its submission, not held here. */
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

function check(intent: SendIntent) {
	if (
		typeof intent.intentId !== "string" ||
		!intent.intentId.trim() ||
		intent.intentId.length > 512 ||
		control.test(intent.intentId)
	)
		throw new TypeError("Send intent IDs must be 1–512 characters without controls");
	if (typeof intent.text !== "string") throw new TypeError("Send intent text must be a string");
	if (intent.mode !== "followUp" && intent.mode !== "steer")
		throw new TypeError("Expected submission mode followUp or steer");
	if (intent.attachments !== undefined && !Array.isArray(intent.attachments))
		throw new TypeError("Send intent attachments must be an array");
	const seen = new Set<string>();
	for (const file of intent.attachments ?? []) {
		if (!file || typeof file.id !== "string") throw new TypeError("An attachment must be a stored file");
		if (seen.has(file.id)) throw new TypeError("An attachment is repeated in one send");
		seen.add(file.id);
	}
}

function fingerprint(intent: SendIntent, store: ReturnType<typeof fileStore>) {
	return digest(
		Buffer.from(
			JSON.stringify({
				text: intent.text,
				mode: intent.mode,
				attachments: (intent.attachments ?? []).map((file) => {
					const stored = store.info(file.id);
					return [file.id, file.name, file.mediaType, file.size, stored.digest];
				}),
			}),
		),
	);
}

const refs = (attachments: readonly FileInfo[]): Attachment[] =>
	attachments.map(({ id, name, mediaType, size }) => ({ id, name, mediaType, size }));

const files = (attachments: readonly Attachment[]): FileInfo[] => attachments.map((file) => ({ ...file }));

/**
 * Admit input under `intent.intentId`, or return the receipt of the identical earlier admission. The fingerprint and
 * the admission share one durable commit; an ID used with another payload is refused.
 */
export async function sendIntent(
	conversation: Conversation,
	store: ReturnType<typeof fileStore>,
	intent: SendIntent,
	context: Context,
): Promise<SendReceipt> {
	check(intent);
	const payload = fingerprint(intent, store);
	return conversation.commit(async (tx) => {
		const record = await tx.doc(SendIntents, `${conversation.id}:${intent.intentId}`, null);
		const existing = await tx.submissionByRequest(conversation.id, intent.intentId);
		if (existing !== undefined) {
			if (!record.found || record.fingerprint !== payload) throw new SendConflictError(intent.intentId);
			return { submissionId: existing.id, attachments: files(record.attachments), replayed: true };
		}
		const submissionId = await conversation.submit(tx, {
			type: "input",
			content: intent.text,
			requestId: intent.intentId,
			whenBusy: intent.mode,
		});
		record.found = true;
		record.fingerprint = payload;
		record.submissionId = submissionId;
		record.attachments = refs(intent.attachments ?? []);
		return { submissionId, attachments: refs(intent.attachments ?? []), replayed: false };
	}, context);
}
