import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgent, type FauxStep } from "../../packages/mason-core/index.ts";

const bash = (command: string): FauxStep => ({
	call: "codemode",
	arguments: {
		code: `const result = await tools.bash(${JSON.stringify({ command })});
if (result.exitCode !== 0) throw new Error(result.output || "bash failed");
return result.output;`,
	},
});
const home = await mkdtemp(join(tmpdir(), "mason-routines-"));
try {
	await cp(new URL("./skills", import.meta.url), join(home, "agent", "skills"), { recursive: true });
	const script = `mkdir -p ../routines && cat > ../routines/invoices.sh <<'SCRIPT'
if test -f paid; then
  echo '{"id":"invoice-374-paid","kind":"invoice","summary":"Invoice 374 was paid"}'
fi
SCRIPT`;
	const { agent } = await createAgent({
		home,
		routines: true,
		faux: [
			bash("cat ../skills/watch/SKILL.md"),
			bash(script),
			{ call: "set_routine", arguments: { name: "invoices", everySeconds: 1 } },
			"Watching invoices.",
			"Invoice 374 was paid.",
			{ call: "set_routine", arguments: { name: "invoices", everySeconds: 0 } },
			"Watcher stopped.",
		],
	});
	try {
		const submission = await agent.submit("Let me know when invoice 374 is paid.", "followUp");
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		await writeFile(join(home, "agent", "workspace", "paid"), "");
		const signal = AbortSignal.timeout(5000);
		while (!(await agent.entries()).some((e) => e.kind === "mason.service-events"))
			await delay(20, undefined, { signal });
		const stopped = await agent.submit("Stop the watcher.", "followUp");
		assert.equal((await stopped.wait(BACKGROUND_CONTEXT)).status, "done");
		console.log("Invoice event received; watcher stopped.");
	} finally {
		await agent.close();
	}
} finally {
	await rm(home, { recursive: true, force: true });
}
