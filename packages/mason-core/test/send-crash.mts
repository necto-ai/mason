import { DatabaseSync } from "node:sqlite";
import { createAgent } from "../index.ts";

const [, , home, stage] = process.argv;
const { agent } = await createAgent({ home: home!, faux: true });
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
	if (sql !== "COMMIT") return exec.call(this, sql);
	const row = this.prepare("SELECT id FROM submissions").get();
	if (!row) return exec.call(this, sql);
	if (stage === "after") exec.call(this, sql);
	process.send?.({ stage, id: row.id });
	// Stop at the commit boundary, before send can return; the parent kills us.
	process.kill(process.pid, "SIGSTOP");
};
await agent.send({ intentId: "interrupted", text: "Send once", mode: "followUp" });
throw new Error("Send returned without hitting the commit checkpoint");
