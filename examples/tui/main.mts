import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	getSelectListTheme,
	initTheme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Editor, matchesKey, ProcessTerminal, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import * as Mason from "../../packages/mason-core/index.ts";

initTheme();
const home = process.env.MASON_HOME ?? join(homedir(), ".mason", "tui");
const config = await Mason.loadHomeConfig(home, { extensions: process.argv.includes("--extensions") });
const { agent, settings } = await Mason.createAgent(config);

const tui = new TuiMainScreen(new ProcessTerminal());
const transcript = new Container();
const editor = new Editor(tui, {
	borderColor: (line) => line,
	selectList: getSelectListTheme(),
});

const model = `${settings.provider}/${settings.model}`;
const status = new Text("", 1, 0);
const submissionError = new Text("", 1, 0);
tui.addChild(new Text(`mason · ${model} · thinking ${settings.thinking} · ctrl+c to quit`, 1, 0));
tui.addChild(transcript);
const helpers = (await import("../delegate/panel.mts")).helperPanel(tui, agent);
for (const item of [status, submissionError, editor]) tui.addChild(item);
tui.setFocus(editor);

function plain(message: Message | undefined): string {
	if (message === undefined || !("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => ("text" in part ? part.text : "")).join("");
}

function show(entry: Mason.EntryRecord): void {
	if (entry.kind === "mason.service-events") transcript.addChild(new Text(plain(entry.model?.[0]), 1, 0));
	else if (Mason.UserEntry.is(entry))
		transcript.addChild(new UserMessageComponent(plain(entry.model?.[0]), getMarkdownTheme()));
	else if (Mason.AssistantEntry.is(entry))
		transcript.addChild(
			new AssistantMessageComponent(entry.model?.[0] as AssistantMessage, false, getMarkdownTheme()),
		);
}

const watch = await agent.watch();
let shown: readonly Mason.EntryRecord[] | undefined;
function render(view: typeof watch.value): void {
	helpers(view);
	if (shown !== view.entries) {
		shown = view.entries;
		transcript.clear();
		for (const entry of shown) show(entry);
	}
	const live = view.docs["pi.live"];
	const queued = view.docs["pi.inbox"]?.items.length ?? 0;
	const tool = live?.tools?.find((slot) => slot.status === "running");
	const state = live?.compactions?.length ? "compacting" : (tool?.name ?? (live?.run ? "working" : "idle"));
	const failure = live?.runFailure;
	status.setText(
		`${state}${queued ? ` · ${queued} queued` : ""}${failure ? ` · ${failure.detail ?? failure.reason}` : ""}`,
	);
	tui.requestRender();
}
render(watch.value);
watch.start(async (call) => {
	if (call.kind === "value") render(call.value);
	else {
		status.setText(`watch: ${String(call.error)}`);
		tui.requestRender();
	}
});

editor.onSubmit = async (input) => {
	const text = input.trim();
	if (text === "") return;
	editor.setText("");
	editor.addToHistory(text);
	submissionError.setText("");
	try {
		await agent.submit(text, "followUp");
	} catch (error) {
		submissionError.setText(String(error));
		tui.requestRender();
	}
};

tui.addInputListener((data) => {
	if (!matchesKey(data, "ctrl+c")) return undefined;
	tui.stop();
	void agent.close().then(() => process.exit(0));
	return { consume: true };
});

tui.start();
