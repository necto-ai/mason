import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
export const MAX_FILE_BYTES = 32 * 1024;
export const MAX_HEADER_BYTES = 8 * 1024;
export const MAX_LIST = 128;
export const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const UNSAFE_TEXT = /[\p{Cc}\p{Cf}]/u;

export type Draft = { readonly name: string; readonly baseRevision: number; readonly markdown: string };

export function validSkillName(name: unknown): name is string {
	return typeof name === "string" && name.length <= MAX_NAME && NAME_PATTERN.test(name);
}

export function skillDescription(value: unknown) {
	if (typeof value !== "string") return;
	const text = value.trim();
	return text && text.length <= MAX_DESCRIPTION && !UNSAFE_TEXT.test(text) ? text : undefined;
}

export function validateSkill({ name, baseRevision, markdown }: Draft): string {
	if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new Error("Invalid base revision");
	if (!validSkillName(name)) throw new Error("Invalid skill name");
	if (typeof markdown !== "string" || !markdown.isWellFormed() || markdown.includes("\0"))
		throw new Error("Invalid skill content");
	if (Buffer.byteLength(markdown, "utf8") > MAX_FILE_BYTES) throw new Error("Skill file exceeds 32 KiB");
	const header = /^\uFEFF?---(?:\r\n?|\n)[\s\S]*?(?:\r\n?|\n)---[ \t]*/.exec(markdown);
	// Pi stops at the first newline followed by "---"; don't accept a later closing delimiter.
	if (!header || !/^(?:\r|\n|$)/.test(markdown.slice(header[0].length))) throw new Error("Invalid skill frontmatter");
	if (Buffer.byteLength(header[0]) > MAX_HEADER_BYTES) throw new Error("Skill header exceeds 8 KiB");
	let parsed: ReturnType<typeof parseFrontmatter>;
	try {
		parsed = parseFrontmatter(markdown);
	} catch {
		throw new Error("Invalid skill frontmatter");
	}
	const frontmatter = parsed.frontmatter;
	if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter))
		throw new Error("Invalid skill frontmatter");
	if (frontmatter.name !== name) throw new Error("Skill name does not match frontmatter");
	const description = skillDescription(frontmatter.description);
	if (!description) throw new Error("Invalid skill description");
	if (frontmatter["disable-model-invocation"] === true || frontmatter.disabled === true)
		throw new Error("Disabled skills are not allowed");
	if (!parsed.body.trim()) throw new Error("Skill body is required");
	return description;
}
