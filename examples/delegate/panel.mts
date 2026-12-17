import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { matchesKey, Text, type TuiMainScreen } from "@earendil-works/pi-tui";
import type { Agent, AgentView, LiveState } from "../../packages/mason-core/index.ts";

type DelegateSlot = { readonly taskId?: TaskId; readonly status: string };

// Sequential foreground delegation has one active slot. Inspect it without redirecting chat input.
export function helperPanel(tui: Pick<TuiMainScreen, "addChild" | "addInputListener" | "requestRender">, agent: Agent) {
	const row = new Text("", 1, 0);
	tui.addChild(row);
	let selected: AbortController | undefined;
	let current: DelegateSlot | undefined;
	function show(detail = "") {
		const controls = `Ctrl+O ${selected ? "hide" : "inspect"} · Ctrl+X stop`;
		row.setText(current?.taskId ? `delegate #${current.taskId} · ${current.status} · ${controls}${detail}` : "");
		tui.requestRender();
	}
	function hide() {
		selected?.abort();
		selected = undefined;
		show();
	}
	async function open(taskId: TaskId, signal: AbortSignal) {
		const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
		const { items } = await agent.harness.commit((tx) => tx.scanConversations({ ownerTaskId: taskId }, 1), ctx);
		const id = items[0]?.id;
		if (id === undefined) {
			hide();
			show(" · helper not ready");
			return;
		}
		const watch = await (await agent.harness.conversation(id, ctx))?.watch(ctx);
		if (!watch) return;
		function render({ docs, entries }: AgentView) {
			const lines = [];
			for (const entry of entries.slice(-8)) {
				const m = entry.model?.[0];
				if (!m || m.role === "system") continue;
				lines.push(`${m.role}: ${JSON.stringify(contentText(m.content).slice(0, 400))}`);
			}
			const running = docs["pi.live"]?.tools?.find((tool) => tool.status === "running");
			if (running) lines.push(`${running.name}: ${JSON.stringify(running.output?.slice(-400) ?? "")}`);
			if (!signal.aborted) show(`\nHelper conversation ${id} (read only)\n${lines.join("\n")}`);
		}
		render(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") render(call.value);
		});
	}
	tui.addInputListener((data) => {
		const taskId = current?.taskId;
		if (!taskId) return;
		if (matchesKey(data, "ctrl+x"))
			void agent.harness.abortTask(taskId, BACKGROUND_CONTEXT).catch(() => show(" · stop failed"));
		else if (matchesKey(data, "ctrl+o")) {
			if (selected) hide();
			else {
				selected = new AbortController();
				const { signal } = selected;
				void open(taskId, signal).catch(() => {
					if (!signal.aborted) show(" · helper unavailable");
				});
			}
		} else return;
		return { consume: true };
	});
	return (view: AgentView) => {
		const live: LiveState | undefined = view.docs["pi.live"];
		const slot = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].find(
			(candidate) => candidate.name === "delegate" && candidate.status === "running",
		);
		if (slot?.taskId === current?.taskId) return;
		current = slot?.taskId === undefined ? undefined : { taskId: slot.taskId, status: slot.status };
		hide();
	};
}
