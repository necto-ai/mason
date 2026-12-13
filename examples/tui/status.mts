import type { AgentView } from "../../packages/mason-core/index.ts";

export function statusLine({ docs }: AgentView, inspect = false) {
	const live = docs["pi.live"];
	const queued = docs["pi.inbox"]?.items.length;
	const tool = live?.tools?.find((slot) => slot.status === "running");
	const busy = live?.compactions?.length ? "compacting" : (tool?.name ?? (live?.run ? "working" : "idle"));
	const state = live?.masonDream?.running !== undefined ? "dreaming" : busy;
	const failure = live?.runFailure;
	const detail = inspect ? `pi.live.masonDream: ${JSON.stringify(live?.masonDream ?? null)}` : undefined;
	return [state, queued && `${queued} queued`, failure?.detail ?? failure?.reason, detail].filter(Boolean).join(" · ");
}
