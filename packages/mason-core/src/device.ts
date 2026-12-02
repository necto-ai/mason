import { homedir } from "node:os";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, ExecutionError, err, type ShellExecOptions } from "@earendil-works/pi-durable/env";
import {
	Connection,
	localDaemon,
	RemoteExecutionEnv,
	type SshConnectOptions,
	sshConnection,
} from "@earendil-works/pi-env";

export type SshDeviceOptions = SshConnectOptions & { readonly workspaceDir: string };

export interface Device {
	readonly env: ExecutionEnv;
	close(): void;
}

export function localDevice(workspaceDir: string): Device {
	const connection = new Connection({
		command: [
			"/usr/bin/env",
			"-i",
			// biome-ignore lint/style/noProcessEnv: forward the host's executable search path to the daemon
			`PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
			`HOME=${homedir()}`,
			localDaemon(),
		],
	});
	const env = new RemoteExecutionEnv({ connection, id: "pi-env:local", cwd: workspaceDir });
	return { env, close: () => connection.close() };
}

class SshExecutionEnv extends RemoteExecutionEnv {
	async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): ReturnType<ExecutionEnv["exec"]> {
		if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		try {
			await this.connection.info();
		} catch {
			// SSH diagnostics include operator paths and endpoints; keep them out of tool results.
			return err(
				new ExecutionError(
					"shell_unavailable",
					"SSH execution environment unavailable (could not start the device connection)",
				),
			);
		}
		const result = await super.exec(command, options, context);
		if (
			!result.ok &&
			result.error.code === "unknown" &&
			/^(pi-env (connection |did not answer|exited ))/.test(result.error.message)
		)
			return err(
				new ExecutionError(
					"shell_unavailable",
					"SSH execution environment unavailable (device connection interrupted)",
				),
			);
		return result;
	}
}

export function sshDevice(options: SshDeviceOptions): Device {
	if (!posix.isAbsolute(options.workspaceDir)) throw new TypeError("ssh.workspaceDir must be an absolute device path");
	const { connection } = sshConnection(options);
	const env = new SshExecutionEnv({ connection, id: "pi-env:ssh", cwd: posix.normalize(options.workspaceDir) });
	return { env, close: () => connection.close() };
}
