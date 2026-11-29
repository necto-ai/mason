import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

/** Load startup settings from a standard home, seeding the settings file if missing. */
export async function loadHomeConfig(rootPath = defaultHome()) {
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
	const root = record(parsed, path, ["provider", "model", "thinking", "tools"]);
	const model = modelSettings(root, `${path}: `);
	let tools: ToolsOptions | undefined;
	if (root.tools !== undefined) {
		const fields = record(root.tools, `${path}: tools`, ["maxDeclared"]);
		if (fields.maxDeclared !== undefined) tools = { maxDeclared: declaredToolLimit(fields, `${path}: `) };
	}
	return { home: rootPath, model, ...(tools && { tools }) };
}
