import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Home {
	readonly home: string;
	readonly serviceDir: string;
	readonly soul: string;
	readonly settings: string;
	readonly auth: string;
	readonly workspaceDir: string;
	readonly dataDir: string;
}

export function defaultHome(name = "mason"): string {
	return join(homedir(), ".mason", name);
}

export function home(path: string): Home {
	const serviceDir = join(path, "service");
	return {
		home: path,
		serviceDir,
		soul: join(serviceDir, "soul.md"),
		settings: join(serviceDir, "settings.json"),
		auth: join(serviceDir, "auth.json"),
		workspaceDir: join(path, "agent", "workspace"),
		dataDir: join(serviceDir, "data"),
	};
}

export async function ensureHome(paths: Home, soul: string, local = true): Promise<void> {
	const directories = [paths.home, paths.serviceDir, paths.dataDir];
	if (local)
		directories.push(
			join(paths.home, "agent"),
			join(paths.home, "agent", "skills"),
			join(paths.home, "agent", "log"),
			paths.workspaceDir,
		);
	for (const directory of directories) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await chmod(directory, 0o700).catch(() => undefined);
	}
	if (local)
		await mkdir(join(paths.workspaceDir, "out"), { mode: 0o700 }).catch((error) => {
			if (error.code !== "EEXIST") throw error;
		});
	if (!existsSync(paths.soul)) await writeFile(paths.soul, `${soul}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function readHouseFile(path: string): Promise<string | undefined> {
	const text = await readFile(path, "utf8").catch(() => undefined);
	const trimmed = text?.trim();
	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}
