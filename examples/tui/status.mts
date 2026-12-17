import type { AgentView } from "../../packages/mason-core/index.ts";

export function statusLine({ docs }: AgentView, inspect = false) {
	const live = docs["pi.live"];
	const queued = docs["pi.inbox"]?.items.length;
	const tool = live?.tools?.find((slot) => slot.status === "running");
	const busy = live?.compactions?.length ? "compacting" : (tool?.name ?? (live?.run ? "working" : "idle"));
	const failure = live?.runFailure;
	const detail = inspect ? `pi.live: ${JSON.stringify(live ?? null)}` : undefined;
	return [busy, queued && `${queued} queued`, failure?.detail ?? failure?.reason, detail].filter(Boolean).join(" · ");
}
