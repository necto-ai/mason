import { devNull, homedir } from "node:os";
import { posix } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
	Connection,
	isConnectionLost,
	localDaemon,
	RemoteError,
	RemoteExecutionEnv,
	type SshConnectOptions,
	sshConnection,
} from "@earendil-works/pi-env";

export type SshDeviceOptions = Omit<SshConnectOptions, "configFile" | "ssh"> & { readonly workspaceDir: string };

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

function redactTransport<Args extends unknown[], Value>(operation: (...args: Args) => Promise<Value>) {
	return async (...args: Args): Promise<Value> => {
		try {
			return await operation(...args);
		} catch (error) {
			if (!isConnectionLost(error)) throw error;
			// Redact before Pi converts the error for a shell, file, or other operation.
			throw new RemoteError({
				code: "shell_unavailable",
				message: "SSH execution environment unavailable",
				lost: true,
			});
		}
	};
}

export function sshDevice(options: SshDeviceOptions): Device {
	if ("configFile" in options || "ssh" in options)
		throw new TypeError("SSH devices do not accept ssh.configFile or a custom ssh program");
	if (!posix.isAbsolute(options.workspaceDir)) throw new TypeError("ssh.workspaceDir must be an absolute device path");
	const { host, user, port, identityFile, knownHostsFile, hostKeyAlias, binary, loginShell, onLog } = options;
	// OpenSSH's -F skips both user and system config. Its additive settings can otherwise introduce
	// another host-key authority or re-enable environment forwarding after Pi's command-line options.
	const { connection } = sshConnection({
		host,
		user,
		port,
		identityFile,
		knownHostsFile,
		hostKeyAlias,
		binary,
		loginShell,
		onLog,
		configFile: devNull,
	});
	connection.info = redactTransport(connection.info.bind(connection));
	connection.request = redactTransport(connection.request.bind(connection));
	connection.session = redactTransport(connection.session.bind(connection));
	const env = new RemoteExecutionEnv({ connection, id: "pi-env:ssh", cwd: posix.normalize(options.workspaceDir) });
	return { env, close: () => connection.close() };
}
