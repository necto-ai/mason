import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MiB = 1024 * 1024;
const maxSnapshotBytes = 256 * MiB;
const defaults = { maxFileBytes: 25 * MiB, maxMessageFiles: 10, maxMessageBytes: 100 * MiB, retentionDays: 90 };
export type FileOptions = Partial<typeof defaults>;

export function fileLimits(options: FileOptions = {}) {
	if (!options || typeof options !== "object" || Array.isArray(options))
		throw new TypeError("files must be an object");
	const limits = { ...defaults, ...options };
	for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 1)
			throw new RangeError(`files.${key} must be a positive integer`);
	}
	if (limits.maxFileBytes > maxSnapshotBytes || limits.retentionDays > 365_000)
		throw new RangeError("File settings are limited to 256 MiB per file and 365,000 retention days");
	return limits;
}

export interface FileInfo {
	readonly id: string;
	readonly name: string;
	readonly mediaType: string;
	readonly size: number;
}
export type FileUpload = Pick<FileInfo, "name"> & { readonly mediaType?: string; readonly bytes: Uint8Array };
export type StoredFile = FileInfo & { readonly bytes: Uint8Array };
export type FileLink = Omit<FileInfo, "id" | "mediaType"> & { readonly source: string; readonly mediaType?: string };
export type FileReference = FileInfo &
	(
		| { readonly kind: "snapshot" }
		| { readonly kind: "link"; open<T>(atSource: (source: string) => Promise<T>): Promise<T> }
	);
export class FileTransferError extends Error {
	readonly code: "missing" | "expired" | "corrupt" | "limit" | "linked" | "unavailable";
	constructor(code: FileTransferError["code"], message: string) {
		super(message);
		this.name = "FileTransferError";
		this.code = code;
	}
}

export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mimeType = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
type FileRow = FileInfo & { expires: number; digest: string; actual: number | null };

function checkDisplay(name: string, mediaType: string) {
	if (typeof name !== "string" || !name.trim() || name.length > 1024 || /[\p{Cc}]/u.test(name))
		throw new TypeError("Expected a display name of 1–1024 characters without controls");
	if (typeof mediaType !== "string" || mediaType.length > 255 || !mimeType.test(mediaType))
		throw new TypeError("Expected a MIME media type without parameters");
}

export function fileStore(path: string, limits: ReturnType<typeof fileLimits>, memory: boolean) {
	closeSync(openSync(path, "a", 0o600));
	const db = new DatabaseSync(path);
	db.exec(`
		PRAGMA auto_vacuum = FULL;
		PRAGMA synchronous = FULL;
		CREATE TABLE IF NOT EXISTS files (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL,
			expires INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB
		) STRICT;
		CREATE TABLE IF NOT EXISTS links (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL, source TEXT NOT NULL
		) STRICT;
		CREATE ${memory ? "TEMP" : ""} TABLE IF NOT EXISTS answers (id INTEGER PRIMARY KEY, resolution TEXT) STRICT;
	`);
	const insert = db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)");
	const metadata = db.prepare(
		"SELECT id, name, mediaType, size, expires, digest, length(bytes) AS actual FROM files WHERE id = ?",
	);
	const payload = db.prepare("SELECT bytes FROM files WHERE id = ?");
	const insertLink = db.prepare("INSERT INTO links VALUES (?, ?, ?, ?, ?)");
	const lookupLink = db.prepare("SELECT * FROM links WHERE id = ?");
	const linked = (id: string) =>
		(uuid.test(id) ? lookupLink.get(id) : undefined) as (FileInfo & { source: string }) | undefined;
	const answer = db.prepare("SELECT resolution FROM answers WHERE id = ?");
	const reserve = db.prepare("INSERT OR IGNORE INTO answers VALUES (?, NULL)");
	const resolve = db.prepare("INSERT OR REPLACE INTO answers VALUES (?, ?)");
	const expire = db.prepare("UPDATE files SET bytes = NULL WHERE expires <= ? AND bytes IS NOT NULL");
	const sweep = () => expire.run(Date.now());
	sweep();
	const timer = setInterval(() => {
		try {
			sweep();
		} catch (error) {
			console.error("mason: file expiry sweep failed", error);
		}
	}, 60_000).unref();

	function store(name: string, bytes: Uint8Array, mediaType = "application/octet-stream"): FileInfo {
		const id = randomUUID();
		const expires = Date.now() + limits.retentionDays * 86_400_000;
		insert.run(id, name, mediaType, bytes.length, expires, digest(bytes), bytes);
		return { id, name, mediaType, size: bytes.length };
	}
	function info(id: string): FileRow {
		const row = (uuid.test(id) ? metadata.get(id) : undefined) as FileRow | undefined;
		if (!row) throw new FileTransferError("missing", "Unknown file ID");
		if (row.expires <= Date.now()) throw new FileTransferError("expired", "File has expired");
		if (row.size !== row.actual || row.size < 0 || row.size > maxSnapshotBytes || !Number.isSafeInteger(row.size))
			throw new FileTransferError("corrupt", "Stored file size differs from its metadata");
		return row;
	}
	function read(id: string): StoredFile {
		const { name, mediaType, size, digest: hash } = info(id);
		const bytes = payload.get(id)?.bytes;
		if (!(bytes instanceof Uint8Array) || bytes.length !== size || digest(bytes) !== hash)
			throw new FileTransferError("corrupt", "Stored file does not match its digest");
		return { id, name, mediaType, size, bytes };
	}
	return {
		async put({ name, mediaType = "application/octet-stream", bytes }: FileUpload): Promise<FileInfo> {
			checkDisplay(name, mediaType);
			if (!(bytes instanceof Uint8Array)) throw new TypeError("File bytes must be a Uint8Array");
			if (bytes.byteLength > limits.maxFileBytes)
				throw new FileTransferError("limit", "Upload exceeds the per-file limit");
			return store(name, new Uint8Array(bytes), mediaType);
		},
		async link({ name, mediaType = "application/octet-stream", size, source }: FileLink): Promise<FileInfo> {
			checkDisplay(name, mediaType);
			if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Expected a non-negative file size");
			if (typeof source !== "string" || !source.trim() || source.length > 1024 || /[\p{Cc}]/u.test(source))
				throw new TypeError("Expected a stable source key of 1–1024 characters without controls");
			const id = randomUUID();
			insertLink.run(id, name, mediaType, size, source);
			return { id, name, mediaType, size };
		},
		async resolve(id: string): Promise<FileReference> {
			const link = linked(id);
			if (!link) {
				const { name, mediaType, size } = info(id);
				return { kind: "snapshot", id, name, mediaType, size };
			}
			const { source, ...display } = link;
			return {
				...display,
				kind: "link",
				async open(atSource) {
					try {
						return await atSource(source);
					} catch {
						throw new FileTransferError("unavailable", "Linked file can't be opened");
					}
				},
			};
		},
		async get(id: string) {
			if (linked(id)) throw new FileTransferError("linked", "Open the linked file at its source");
			return read(id);
		},
		isLinked: (id: string) => linked(id) !== undefined,
		info,
		read,
		reserve: (id: number) => reserve.run(id),
		resolution(id: number): Record<string, string | null> | null | undefined {
			const row = answer.get(id);
			return row?.resolution === null ? null : row && JSON.parse(row.resolution as string);
		},
		finish(id: number, refs: ReadonlyMap<string, Uint8Array | undefined>): undefined {
			db.exec("BEGIN IMMEDIATE");
			try {
				if (!answer.get(id)?.resolution) {
					const resolved: Record<string, string | null> = {};
					for (const [path, bytes] of refs)
						resolved[path] = bytes ? store(path.split("/").at(-1)!, bytes).id : null;
					resolve.run(id, JSON.stringify(resolved));
				}
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		close() {
			if (!db.isOpen) return;
			clearInterval(timer);
			db.close();
		},
	};
}
