import { type Context, withoutAbortSignal } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { digest, type StoredFile } from "./file-store.ts";

// Pi's noFollow only covers the leaf. Open each component relative to a pinned parent on the device.
const deviceIO = String.raw`
import base64, hashlib, os, secrets, stat, sys
mode, target, size, *args = sys.argv[1:]
size = int(size)
parts = target.split('/')
root = os.open('.', os.O_DIRECTORY)
for part in parts[:-1]:
    if mode == 'stage':
        try: os.mkdir(part, 0o700, dir_fd=root)
        except FileExistsError: pass
    child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
    os.close(root)
    root = child
name = parts[-1]
def read(directory, name, limit):
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory), 'rb', buffering=0) as file:
        before = os.fstat(file.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
            raise ValueError('refused file')
        data = file.read(before.st_size)
        after = os.fstat(file.fileno())
        if (len(data), before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise ValueError('file changed')
        return data
if mode == 'export':
    data = read(root, name, size)
    sys.stdout.buffer.write(hashlib.sha256(data).hexdigest().encode() + b'\n')
    sys.stdout.buffer.write(base64.b64encode(data))
    sys.exit(0)
def verified(directory, name):
    data = read(directory, name, size)
    if len(data) != size or hashlib.sha256(data).hexdigest() != args[0]:
        raise ValueError('verification failed')
    return data
if mode == 'check':
    verified(root, name)
    sys.exit(0)
source = verified(None, args[1])
temp = '.mason-' + secrets.token_hex(16)
with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=root), 'wb') as file:
    try:
        file.write(source)
        file.flush()
        verified(root, temp)
        os.replace(temp, name, src_dir_fd=root, dst_dir_fd=root)
        verified(root, name)
    finally:
        try: os.unlink(temp, dir_fd=root)
        except FileNotFoundError: pass
`;

export async function exportBytes(env: ExecutionEnv, path: string, limit: number, context: Context) {
	if (path.split("/").some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === ".."))
		return undefined;
	const chunks: string[] = [];
	const headerBytes = 65;
	let length = 0;
	const result = await env.exec(
		["python3", "-I", "-c", deviceIO, "export", path, String(limit)],
		{
			timeout: 60,
			onOutput(text, _context, { stream }) {
				if (stream !== "stdout") return;
				length += text.length;
				if (length > headerBytes + 4 * Math.ceil(limit / 3)) throw new Error("Invalid file output");
				chunks.push(text);
			},
		},
		context,
	);
	if (!result.ok || result.value.exitCode !== 0 || length < headerBytes || (length - headerBytes) % 4 !== 0)
		return undefined;
	const output = chunks.join("");
	const bytes = Buffer.from(output.slice(headerBytes), "base64");
	return output[64] === "\n" && bytes.length <= limit && output.slice(0, 64) === digest(bytes) ? bytes : undefined;
}

export async function stageFile(env: ExecutionEnv, file: StoredFile, context: Context) {
	const leaf = file.name.split(/[/\\]/).at(-1)!;
	const name = leaf.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 150);
	const path = `inbox/${file.id}/${name && !/^\.+$/.test(name) ? name : "file"}`;
	const args = [path, String(file.size), digest(file.bytes)];
	const run = async (mode: string, ...extra: string[]) =>
		getOrThrow(await env.exec(["python3", "-I", "-c", deviceIO, mode, ...args, ...extra], { timeout: 60 }, context))
			.exitCode;
	if ((await run("check")) !== 0) {
		const dir = getOrThrow(await env.createTempDir("mason-inbox-", context));
		try {
			const tmp = getOrThrow(await env.joinPath([dir, "bytes"], context));
			getOrThrow(await env.writeFile(tmp, file.bytes, context));
			if ((await run("stage", tmp)) !== 0) throw new Error("Could not stage attachment");
		} finally {
			await env.remove(dir, { recursive: true, force: true }, withoutAbortSignal(context));
		}
	}
	return getOrThrow(await env.absolutePath(path, context));
}
