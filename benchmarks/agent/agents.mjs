import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import { AssistantEntry, createHelper } from "../../packages/mason-core/index.ts";

import { model } from "./model.mjs";

export async function mason({ tools, call, prompt, instructions, next }, baseUrl, home, signal) {
	await mkdir(`${home}/service/data`, { recursive: true });
	await writeFile(
		`${home}/service/data/models.json`,
		JSON.stringify({
			providers: {
				bench: {
					api: "openai-completions",
					apiKey: "local",
					baseUrl,
					models: [
						{
							id: model,
							reasoning: true,
							contextWindow: 1000000,
							maxTokens: 4096,
							compat: {
								thinkingFormat: "deepseek",
								requiresReasoningContentOnAssistantMessages: true,
								supportsDeveloperRole: false,
								supportsStore: false,
							},
						},
					],
				},
			},
		}),
	);
	const agent = await createHelper(
		{ home, model: { provider: "bench", model, thinking: "low" } },
		tools.map((t) => ({
			executionMode: "sequential",
			replay: "unsafe",
			...t,
			async execute(args, _api, context) {
				const active = context.abortSignal ? AbortSignal.any([signal, context.abortSignal]) : signal;
				return { output: [{ type: "text", text: await call(t.name, args, active) }] };
			},
		})),
		instructions,
	);
	try {
		let final = "";
		const stop = () => agent.conversation.abort(ctx).catch(() => {});
		signal.addEventListener("abort", stop, { once: true });
		do {
			signal.throwIfAborted();
			const submission = await agent.submit(prompt, "followUp");
			const result = await submission.wait(ctx);
			if (result.status !== "done") throw Error(`Mason ${result.status}`);
			const msg = (await agent.entries(200)).filter(AssistantEntry.is).at(-1)?.model?.[0];
			final = contentText(msg?.content ?? "");
			prompt = next?.(final);
		} while (prompt);
		signal.removeEventListener("abort", stop);
		return final;
	} finally {
		await agent.close();
	}
}

export async function hermes({ tools, call, prompt, instructions, next }, baseUrl, home, signal) {
	if (!tools.length) throw Error("The Hermes benchmark requires a nonempty supplied toolset");
	const child = spawn(process.env.HERMES_PYTHON ?? "python3", [`${import.meta.dirname}/hermes.py`], {
		cwd: home,
		signal,
		env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, PYTHONPATH: process.env.HERMES_SOURCE ?? "" },
		stdio: ["pipe", "pipe", "ignore"],
	});
	child.on("error", () => {});
	child.stdin.on("error", () => {});
	const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
	send({ tools, prompt, instructions, baseUrl, model, multi: !!next });
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			const msg = JSON.parse(line);
			if ("final" in msg) {
				const more = next?.(msg.final);
				if (!more) return msg.final;
				send({ prompt: more });
				continue;
			}
			send({ text: await call(msg.name, msg.arguments, signal) });
		}
		throw Error("Hermes process exited");
	} finally {
		child.stdin.end();
		child.kill();
	}
}
