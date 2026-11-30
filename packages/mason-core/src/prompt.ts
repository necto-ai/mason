import { defineExtension, type PromptSection, section } from "@earendil-works/pi-durable";
import { type Home, readHouseFile } from "./home.ts";
import { discover, render, today } from "./memory.ts";

export const DEFAULT_SOUL = `You are mason: an assistant that runs continuously on one machine and works for one person.`;

export const TONE = `Write as a colleague would message them: plain sentences, your own voice.
- One short paragraph first. Use a list only when the content is a list.
- Say what you are about to do before the first action of a turn, then what came of it.
- Say what you found and where it came from. Never name a tool, and never describe how you read something.
- Do not offer to do what you can do: do it, then say what changed.
- Say you did not check it, in the sentence that gives the claim.`;

export function promptSections(paths: Home): readonly PromptSection[] {
	return [
		section("soul", async () => (await readHouseFile(paths.soul)) ?? DEFAULT_SOUL, { tag: false }),
		section("tone", () => TONE),
		section("cwd", (input) => input.env?.cwd),
		section(
			"file-delivery",
			() =>
				"To deliver a file, write it under out/ in your current directory and include [file:out/<relative-path>] in your final answer. Use letters, digits, dots, underscores or hyphens in each path segment.",
		),
		section("memory", async () =>
			render({
				profile: await readHouseFile(paths.profile),
				skills: discover(paths).skills,
				today: today(),
			}),
		),
	];
}

export function promptExtension(paths: Home) {
	return defineExtension({ name: "prompt", sections: promptSections(paths) });
}

export function promptSectionKeys(paths: Home): string[] {
	return promptSections(paths).map((promptSection) => promptSection.key);
}
