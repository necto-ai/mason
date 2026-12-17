import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SshSandboxHandle } from "./ssh-sandbox.ts";
import type { SandboxCreateInput } from "./types.ts";

const runFile = promisify(execFile);

export interface PodmanSandboxOptions {
	/** Image with sshd, git, and the scenario toolchain (Node, Chromium/Playwright, ffmpeg as needed). */
	readonly image: string;
	/** Host checkout copied explicitly into each fresh container; no host directory is mounted. */
	readonly sourceDir?: string;
	/** Repository directory inside the container (default /repo). */
	readonly repoDir?: string;
	/** Optional trusted container setup command run before the sandbox is handed out. */
	readonly setupCommand?: string;
	readonly podman?: string;
	readonly sshWaitMs?: number;
	readonly baseEnv?: Readonly<Record<string, string>>;
}

const SSHD_CONFIG = `Port 2222
ListenAddress 0.0.0.0
HostKey /fixture/host_key
AuthorizedKeysFile /fixture/authorized_keys
PermitRootLogin prohibit-password
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
PidFile none
PrintMotd no
AcceptEnv LANG LC_*
`;

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const connected = await new Promise<boolean>((resolve) => {
			const socket = connect({ host: "127.0.0.1", port });
			const done = (value: boolean) => {
				socket.destroy();
				resolve(value);
			};
			socket.once("connect", () => done(true));
			socket.once("error", () => done(false));
			socket.setTimeout(500, () => done(false));
		});
		if (connected) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
	}
	throw new Error("sandbox SSH port did not become ready");
}

/**
 * Start one fresh rootless Podman container per run, copy source and keys in (never bind-mount a host directory),
 * and expose only a loopback port for SSH. The container is removed on dispose.
 */
export function podmanSandboxProvisioner(
	options: PodmanSandboxOptions,
): (input: SandboxCreateInput) => Promise<SshSandboxHandle> {
	const podman = options.podman ?? "podman";
	const repoDir = options.repoDir ?? "/repo";
	const waitMs = options.sshWaitMs ?? 15_000;
	return async (input: SandboxCreateInput) => {
		const fixture = await mkdtemp(join(tmpdir(), "proof-podman-"));
		const containerDir = join(fixture, "fixture");
		const hostDir = join(fixture, "host");
		await runFile("mkdir", ["-p", containerDir, hostDir]);
		await chmod(fixture, 0o700);
		const name = `proof-sandbox-${input.runId.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 48)}-${randomUUID().slice(0, 8)}`;
		let started = false;
		const cleanup = async () => {
			if (started || (await containerExists(podman, name))) {
				await runFile(podman, ["rm", "--force", "--time", "1", name]).catch(() => undefined);
			}
			await rm(fixture, { recursive: true, force: true }).catch(() => undefined);
		};
		try {
			await runFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(containerDir, "host_key")]);
			await runFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(hostDir, "client")]);
			await writeFile(join(containerDir, "sshd_config"), SSHD_CONFIG, { mode: 0o600 });
			const clientPublic = await readFile(join(hostDir, "client.pub"), "utf8");
			await writeFile(join(containerDir, "authorized_keys"), clientPublic, { mode: 0o600 });
			const hostPublic = (await runFile("ssh-keygen", ["-y", "-f", join(containerDir, "host_key")])).stdout.trim();
			await writeFile(join(hostDir, "known_hosts"), `proof-sandbox ${hostPublic}\n`, { mode: 0o600 });
			await runFile(podman, [
				"create",
				"--name",
				name,
				"--label",
				"proof.sandbox=1",
				"--publish",
				"127.0.0.1::2222",
				options.image,
			]);
			await runFile(podman, ["cp", containerDir, `${name}:/fixture`]);
			if (options.sourceDir !== undefined) {
				await runFile(podman, ["cp", options.sourceDir, `${name}:${repoDir}`]);
			}
			await runFile(podman, ["start", name]);
			started = true;
			if (options.setupCommand !== undefined) {
				try {
					await runFile(podman, ["exec", name, "sh", "-lc", options.setupCommand], {
						maxBuffer: 16 * 1024 * 1024,
					});
				} catch {
					throw new Error("sandbox setup command failed");
				}
			}
			const portText = (await runFile(podman, ["port", name, "2222"])).stdout.trim().split("\n")[0] ?? "";
			const port = Number(portText.slice(portText.lastIndexOf(":") + 1));
			if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("sandbox published no SSH port");
			await waitForPort(port, waitMs);
			let disposed = false;
			return {
				ssh: {
					host: "127.0.0.1",
					port,
					user: "root",
					identityFile: join(hostDir, "client"),
					knownHostsFile: join(hostDir, "known_hosts"),
					hostKeyAlias: "proof-sandbox",
				},
				repoDir,
				baseEnv: options.baseEnv ?? {
					PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
					HOME: "/root",
				},
				dispose: async () => {
					if (disposed) return;
					disposed = true;
					await cleanup();
				},
			};
		} catch (error) {
			await cleanup();
			throw error;
		}
	};
}

async function containerExists(podman: string, name: string): Promise<boolean> {
	try {
		await runFile(podman, ["container", "exists", name]);
		return true;
	} catch {
		return false;
	}
}
