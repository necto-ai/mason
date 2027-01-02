import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type Home = Readonly<ReturnType<typeof home>>;

export function defaultHome(name = "mason"): string {
	return join(homedir(), ".mason", name);
}

export function home(path: string) {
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
	if (local) for (const sub of ["", "skills", "log", "workspace"]) directories.push(join(paths.home, "agent", sub));
	for (const directory of directories) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await chmod(directory, 0o700).catch(() => undefined);
	}
	if (!existsSync(paths.soul)) await writeFile(paths.soul, `${soul}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function readHouseFile(path: string): Promise<string | undefined> {
	const text = await readFile(path, "utf8").catch(() => undefined);
	const trimmed = text?.trim();
	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}
