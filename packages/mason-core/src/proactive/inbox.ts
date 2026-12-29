import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { DeviceMemory } from "../prompt/memory.ts";
import type { Source } from "./events.ts";

export function inbox(env: ExecutionEnv, memory: DeviceMemory): Source {
	const skill = readFileSync(new URL("../prompt/automation/SKILL.md", import.meta.url), "utf8");
	return {
		name: "inbox",
		async run({ signal, emit }) {
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			while (!signal.aborted) {
				let changed = Promise.withResolvers<void>();
				const wake = () => changed.resolve();
				signal.addEventListener("abort", wake);
				try {
					await memory.run("install", context, skill);
					const watch = await env.watch(
						[{ path: `${memory.root}/inbox`, exclude: { hidden: true } }],
						wake,
						context,
					);
					if (!watch.ok) throw watch.error;
					try {
						while (!signal.aborted) {
							changed = Promise.withResolvers<void>();
							const batch: [string, string, string][] = JSON.parse(await memory.run("scan", context));
							for (const [id, summary, token] of batch) {
								await emit({ id, kind: "message", summary });
								await memory.run("ack", context, id, token);
							}
							if (!batch.length && !signal.aborted) await changed.promise;
						}
					} finally {
						await watch.value.stop(BACKGROUND_CONTEXT);
					}
				} catch {
					if (!signal.aborted) await delay(1000, undefined, { signal }).catch(() => {});
				} finally {
					signal.removeEventListener("abort", wake);
				}
			}
		},
	};
}
