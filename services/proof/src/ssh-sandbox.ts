import { devNull } from "node:os";
import { posix } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { RemoteExecutionEnv, type SshConnectOptions, sshConnection } from "@earendil-works/pi-env";
import type {
	SandboxArtifact,
	SandboxCreateInput,
	SandboxFactory,
	SandboxObservation,
	SandboxRunRequest,
	SandboxSession,
	ScenarioArtifact,
} from "./types.ts";

export type SshSandboxTarget = Omit<SshConnectOptions, "configFile" | "ssh">;

export interface SshSandboxHandle {
	readonly ssh: SshSandboxTarget;
	/** Absolute repository directory inside the fresh sandbox. */
	readonly repoDir: string;
	/** Safe base environment for commands (for example PATH and HOME), never host secrets. */
	readonly baseEnv?: Readonly<Record<string, string>>;
	dispose(): Promise<void>;
}

export interface SshSandboxOptions {
	/** Start one fresh sandbox and return how the host reaches it. */
	readonly provision: (input: SandboxCreateInput) => Promise<SshSandboxHandle>;
	readonly maxArtifactBytes?: number;
	readonly maxOutputChars?: number;
}

function cleanText(value: string, label: string): string {
	if (value === "" || /[\s\x00-\x1f\x7f]/.test(value) || value.startsWith("-"))
		throw new TypeError(`${label} is not a safe SSH setting`);
	return value;
}

function cleanPath(value: string, label: string): string {
	if (!posix.isAbsolute(value) || /[\x00-\x1f\x7f"]/.test(value))
		throw new TypeError(`${label} must be an absolute POSIX path`);
	return value;
}

function validateTarget(target: SshSandboxTarget): SshSandboxTarget {
	if ("configFile" in target || "ssh" in target)
		throw new TypeError("Proof SSH sandboxes fix the OpenSSH config themselves");
	const port = target.port;
	if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
		throw new TypeError("ssh.port must be an integer from 1 to 65535");
	return {
		host: cleanText(target.host, "ssh.host"),
		knownHostsFile: cleanPath(target.knownHostsFile, "ssh.knownHostsFile"),
		hostKeyAlias: cleanText(target.hostKeyAlias, "ssh.hostKeyAlias"),
		...(target.user !== undefined && { user: cleanText(target.user, "ssh.user") }),
		...(port !== undefined && { port }),
		...(target.identityFile !== undefined && { identityFile: cleanPath(target.identityFile, "ssh.identityFile") }),
		...(target.binary !== undefined && { binary: cleanPath(target.binary, "ssh.binary") }),
		...(target.loginShell !== undefined && { loginShell: target.loginShell }),
		...(target.onLog !== undefined && { onLog: target.onLog }),
	};
}

function safeRelative(path: string): boolean {
	return path !== "" && !path.startsWith("/") && !path.split("/").includes("..");
}

function mimeFor(kind: ScenarioArtifact["kind"]): string {
	if (kind === "screenshot") return "image/png";
	if (kind === "video") return "video/webm";
	return "text/plain";
}

/** Run scenarios in a fresh SSH-reached Linux sandbox, keeping host state and credentials outside it. */
export class SshSandboxFactory implements SandboxFactory {
	readonly #options: SshSandboxOptions;

	constructor(options: SshSandboxOptions) {
		this.#options = options;
	}

	async create(input: SandboxCreateInput): Promise<SandboxSession> {
		const handle = await this.#options.provision(input);
		const repoDir = cleanPath(handle.repoDir, "sandbox.repoDir");
		const ssh = validateTarget(handle.ssh);
		const { connection } = sshConnection({ ...ssh, configFile: devNull });
		const env = new RemoteExecutionEnv({
			connection,
			id: `proof-sandbox:${input.runId}`,
			cwd: repoDir,
		});
		let disposed = false;
		let cleanedEnv = false;
		const cleanup = async () => {
			if (disposed) return;
			disposed = true;
			if (!cleanedEnv) {
				cleanedEnv = true;
				await env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
			}
			connection.close();
			await handle.dispose().catch(() => undefined);
		};
		const baseEnv = handle.baseEnv ?? {
			PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			HOME: "/root",
		};
		const maxArtifactBytes = this.#options.maxArtifactBytes ?? 50 * 1024 * 1024;
		const maxOutputChars = this.#options.maxOutputChars ?? 256 * 1024;
		try {
			if (input.source.bundle) {
				const bundlePath = `/tmp/proof-source-${input.runId.replace(/[^a-zA-Z0-9_.-]/g, "-")}.bundle`;
				const written = await env.writeFile(bundlePath, input.source.bundle, BACKGROUND_CONTEXT);
				if (!written.ok) throw new Error("could not seed source bundle");
				const remove = await env.exec(
					["rm", "-rf", "--", repoDir],
					{ env: { ...baseEnv }, inheritEnv: false },
					BACKGROUND_CONTEXT,
				);
				if (!remove.ok || remove.value.exitCode !== 0) throw new Error("could not reset sandbox workspace");
				const clone = await env.exec(
					["git", "clone", "--quiet", bundlePath, repoDir],
					{ env: { ...baseEnv }, inheritEnv: false },
					BACKGROUND_CONTEXT,
				);
				await env.exec(["rm", "-f", bundlePath], { env: { ...baseEnv }, inheritEnv: false }, BACKGROUND_CONTEXT);
				if (!clone.ok || clone.value.exitCode !== 0) throw new Error("could not seed sandbox source");
			}
			return {
				id: `ssh-sandbox:${input.runId}`,
				run: async (request: SandboxRunRequest): Promise<SandboxObservation> => {
					if (disposed) throw new Error("sandbox is disposed");
					if (request.signal.aborted) throw new Error("sandbox request aborted");
					if (!/^[0-9a-f]{7,64}$/i.test(request.commit)) throw new Error("invalid sandbox commit");
					const context = withAbortSignal(request.signal, BACKGROUND_CONTEXT);
					const envForCommand = { ...baseEnv, ...request.env };
					const checkout = await env.exec(
						["git", "-C", repoDir, "checkout", "--force", "--detach", request.commit],
						{ cwd: repoDir, env: { ...baseEnv }, inheritEnv: false },
						context,
					);
					if (!checkout.ok || checkout.value.exitCode !== 0) throw new Error("sandbox checkout failed");
					let output = "";
					let exitCode = 0;
					const scenario = request.scenario;
					if (scenario.command !== undefined) {
						const result = await env.exec(
							scenario.command,
							{
								cwd: repoDir,
								env: envForCommand,
								inheritEnv: false,
								onOutput: (text) => {
									if (output.length < maxOutputChars) output += text;
								},
							},
							context,
						);
						if (!result.ok) throw new Error("sandbox command failed");
						exitCode = result.value.exitCode;
						if (output.length > maxOutputChars) output = output.slice(0, maxOutputChars);
					}
					const artifacts: SandboxArtifact[] = [];
					for (const spec of scenario.artifacts ?? []) {
						if (!safeRelative(spec.path)) throw new Error("invalid sandbox artifact path");
						const remotePath = posix.join(repoDir, spec.path);
						const info = await env.fileInfo(remotePath, context);
						if (!info.ok) throw new Error("sandbox artifact missing");
						if (info.value.kind !== "file") throw new Error("sandbox artifact is not a regular file");
						if (info.value.size > maxArtifactBytes) throw new Error("sandbox artifact is too large");
						const data = await env.readBinaryFile(remotePath, context);
						if (!data.ok) throw new Error("sandbox artifact unreadable");
						const name = spec.name ?? posix.basename(spec.path);
						if (spec.kind === "text" || spec.kind === "command") {
							artifacts.push({
								kind: spec.kind,
								name,
								mime: mimeFor(spec.kind),
								text: new TextDecoder().decode(data.value),
							});
						} else {
							artifacts.push({
								kind: spec.kind,
								name,
								mime: mimeFor(spec.kind),
								bytes: data.value,
							});
						}
					}
					return { exitCode, output, artifacts };
				},
				dispose: cleanup,
			};
		} catch (error) {
			await cleanup();
			throw error;
		}
	}
}
