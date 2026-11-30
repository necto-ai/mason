import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createAgent } from "../index.ts";

const home = process.argv[2]!;
const checkpoint = process.argv[3] ?? "reading";
if (checkpoint === "reading") {
	const exec = RemoteExecutionEnv.prototype.exec;
	RemoteExecutionEnv.prototype.exec = function (command, options, context) {
		if (Array.isArray(command) && command[4] === "export") {
			process.send?.("reading");
			process.kill(process.pid, "SIGSTOP");
			return new Promise(() => undefined);
		}
		return exec.call(this, command, options, context);
	};
} else {
	const exec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (sql) {
		exec.call(this, sql);
		if (sql === "COMMIT" && this.prepare("SELECT 1 FROM sqlite_master WHERE name = 'answers'").get()) {
			process.send?.("committed");
			process.kill(process.pid, "SIGSTOP");
		}
	};
}
const { agent } = await createAgent({ home, faux: ["Export [file:out/value]"] });
await writeFile(join(home, "agent", "workspace", "out", "value"), Uint8Array.of(255, 0, 42));
await agent.submit("Export", "followUp");
await agent.conversation.waitForIdle(BACKGROUND_CONTEXT);
