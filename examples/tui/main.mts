import { homedir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import * as Ui from "@earendil-works/pi-coding-agent";
import { Container, Editor, matchesKey, ProcessTerminal, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import * as Mason from "../../packages/mason-core/index.ts";
import { statusLine } from "./status.mts";

Ui.initTheme();
const home = process.env.MASON_HOME ?? join(homedir(), ".mason", "tui");
const config = await Mason.loadHomeConfig(home, { extensions: process.argv.includes("--extensions") });
const library = process.env.MASON_SKILL_LIBRARY
	? await Mason.openSkillLibrary(process.env.MASON_SKILL_LIBRARY)
	: undefined;
const { agent, settings } = await Mason.createAgent({
	...config,
	inbox: process.argv.includes("--inbox"),
	sharedSkills: library?.access("read"),
});

const tui = new TuiMainScreen(new ProcessTerminal());
const transcript = new Container();
const editor = new Editor(tui, {
	borderColor: (line) => line,
	selectList: Ui.getSelectListTheme(),
});

const model = `${settings.provider}/${settings.model}`;
const status = new Text("", 1, 0);
const submissionError = new Text("", 1, 0);
tui.addChild(new Text(`mason · ${model} · thinking ${settings.thinking} · ctrl+d inspect · ctrl+c to quit`, 1, 0));
tui.addChild(transcript);
for (const item of [status, submissionError, editor]) tui.addChild(item);
tui.setFocus(editor);

let inspect = false;
function show(entry: Mason.EntryRecord): void {
	const text = () => contentText(entry.model?.[0]?.content ?? "");
	if (entry.kind === "mason.service-events") transcript.addChild(new Text(text(), 1, 0));
	else if (Mason.UserEntry.is(entry)) transcript.addChild(new Ui.UserMessageComponent(text(), Ui.getMarkdownTheme()));
	else if (Mason.AssistantEntry.is(entry))
		transcript.addChild(
			new Ui.AssistantMessageComponent(entry.model?.[0] as AssistantMessage, false, Ui.getMarkdownTheme()),
		);
}

const watch = await agent.watch();
let shown: readonly Mason.EntryRecord[] | undefined;
function render(view: typeof watch.value): void {
	if (shown !== view.entries) {
		shown = view.entries;
		transcript.clear();
		for (const entry of shown) show(entry);
	}
	status.setText(statusLine(view, inspect));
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
	if (matchesKey(data, "ctrl+d")) {
		inspect = !inspect;
		render(watch.value);
		return { consume: true };
	}
	if (!matchesKey(data, "ctrl+c")) return undefined;
	tui.stop();
	void agent
		.close()
		.then(() => library?.close())
		.then(() => process.exit(0));
	return { consume: true };
});

tui.start();
