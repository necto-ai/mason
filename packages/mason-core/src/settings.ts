import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import type { SshDeviceOptions } from "./device.ts";
import { type MasonExtension, sourceName } from "./events.ts";
import { defaultHome, home } from "./home.ts";
import { DEFAULT_MODEL_SETTINGS, modelSettings } from "./models.ts";
import { declaredToolLimit, type ToolsOptions } from "./tools.ts";

function record(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError(`${label}: expected an object`);
	}
	const fields = value as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (!keys.includes(key)) throw new Error(`${label}: unknown setting "${key}"`);
	}
	return fields;
}

export const extensionFiles = new WeakMap<MasonExtension, string>();

/** The `ssh` block of `settings.json`: the endpoint, without the fields that only code can choose safely. */
function sshSettings(value: unknown, label: string): SshDeviceOptions {
	const fields = record(value, `${label}ssh`, [
		"host",
		"port",
		"user",
		"identityFile",
		"configFile",
		"knownHostsFile",
		"hostKeyAlias",
		"workspaceDir",
	]);
	const text = (name: string) => {
		const field = fields[name];
		if (typeof field !== "string" || field === "")
			throw new TypeError(`${label}ssh.${name} must be a non-empty string`);
		if (field.startsWith("-")) throw new TypeError(`${label}ssh.${name} must not start with "-"`);
		// Pi refuses whitespace in these itself; naming the file here keeps the failure out of an ssh diagnostic.
		if (/[\s\x00-\x1f\x7f]/.test(field))
			throw new TypeError(`${label}ssh.${name} must not contain spaces or control characters`);
		return field;
	};
	const path = (name: string) => {
		const field = fields[name];
		if (typeof field !== "string" || field === "")
			throw new TypeError(`${label}ssh.${name} must be a non-empty string`);
		if (!posix.isAbsolute(field)) throw new TypeError(`${label}ssh.${name} must be an absolute path`);
		// A space is fine here: Pi quotes the path into an ssh option. A control character or a quote is not.
		if (/[\x00-\x1f\x7f"]/.test(field))
			throw new TypeError(`${label}ssh.${name} must not contain control characters or a double quote`);
		return field;
	};
	const maybe = (name: string) => (fields[name] === undefined ? undefined : text(name));
	const rawPort = fields.port;
	if (
		rawPort !== undefined &&
		(typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535)
	)
		throw new TypeError(`${label}ssh.port must be an integer from 1 to 65535`);
	const port = typeof rawPort === "number" ? rawPort : undefined;
	const user = maybe("user");
	const identityFile = fields.identityFile === undefined ? undefined : path("identityFile");
	const configFile = fields.configFile === undefined ? undefined : path("configFile");
	return {
		host: text("host"),
		hostKeyAlias: text("hostKeyAlias"),
		knownHostsFile: path("knownHostsFile"),
		workspaceDir: path("workspaceDir"),
		...(port === undefined ? {} : { port }),
		...(user === undefined ? {} : { user }),
		...(identityFile === undefined ? {} : { identityFile }),
		...(configFile === undefined ? {} : { configFile }),
	};
}

async function loadExtensions(dir: string): Promise<MasonExtension[]> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const files = (await readdir(dir, { withFileTypes: true }))
		.filter((entry) => entry.isFile() && /\.(mjs|mts)$/.test(entry.name))
		.map((entry) => entry.name)
		.sort();
	const extensions = new Map<string, MasonExtension>();
	for (const name of files) {
		const file = join(dir, name);
		try {
			const { default: extension } = await import(pathToFileURL(file).href);
			if (
				!extension ||
				typeof extension !== "object" ||
				typeof extension.name !== "string" ||
				!extension.name.trim()
			)
				throw new TypeError("Expected a MasonExtension default export with a non-empty name");
			for (const key of ["tools", "sections", "hooks", "wraps", "tasks", "services"]) {
				const items = extension[key];
				if (
					items !== undefined &&
					(!Array.isArray(items) || items.some((item) => !item || typeof item !== "object"))
				)
					throw new TypeError(`Expected ${key} to be an array of registrations`);
			}
			for (const source of extension.services ?? []) {
				if (typeof source.name !== "string" || !sourceName.test(source.name) || typeof source.run !== "function")
					throw new TypeError("Expected each service to have a valid name and a run function");
			}
			const previous = extensions.get(extension.name);
			if (previous)
				throw new Error(`Duplicate extension "${extension.name}" (also in ${extensionFiles.get(previous)})`);
			extensionFiles.set(extension, file);
			extensions.set(extension.name, extension);
		} catch (cause) {
			throw new Error(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		}
	}
	return [...extensions.values()];
}

/** Load home settings, and import trusted local code only with an explicit opt-in. */
export async function loadHomeConfig(rootPath = defaultHome(), options: { readonly extensions?: boolean } = {}) {
	const { settings: path, serviceDir } = home(rootPath);
	if (!existsSync(path)) {
		await mkdir(serviceDir, { recursive: true, mode: 0o700 });
		await writeFile(path, `${JSON.stringify(DEFAULT_MODEL_SETTINGS, null, "\t")}\n`, {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		}).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const root = record(parsed, path, ["provider", "model", "thinking", "tools", "ssh"]);
	const model = modelSettings(root, `${path}: `);
	const ssh = root.ssh === undefined ? undefined : sshSettings(root.ssh, `${path}: `);
	let tools: ToolsOptions | undefined;
	if (root.tools !== undefined) {
		const fields = record(root.tools, `${path}: tools`, ["maxDeclared"]);
		if (fields.maxDeclared !== undefined) tools = { maxDeclared: declaredToolLimit(fields, `${path}: `) };
	}
	const extensions = options.extensions === true ? await loadExtensions(join(serviceDir, "extensions")) : undefined;
	return { home: rootPath, model, ...(tools && { tools }), ...(ssh && { ssh }), ...(extensions && { extensions }) };
}
