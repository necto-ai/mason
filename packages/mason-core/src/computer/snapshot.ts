export type Node = {
	role: string;
	name?: string;
	value?: string;
	ref_id?: string;
	states?: string[];
	children?: Node[];
};

export type Target = { id: string; web: boolean; role: string };
// Only synthetic or explicitly approved screens belong in this session.
// Suppress whole lines rather than guessing where a sensitive value ends.
export function redact(text: string) {
	return text
		.split("\n")
		.map((line) =>
			/password|passcode|secret|one[- ]time code|recovery code|\b(pin|otp|cvv|token)\b|card number|authorization:|bearer |api[_ -]?key/i.test(
				line,
			)
				? "[sensitive field omitted]"
				: line,
		)
		.join("\n");
}

export type Register = (target: Target) => string;

function hidden({ role, states = [] }: Node) {
	return (
		states.includes("hidden") ||
		states.includes("offscreen") ||
		/password|protected/i.test([role, ...states].join(" "))
	);
}

function findPage(root: Node): Node | undefined {
	if (hidden(root)) return;
	if (root.role === "webarea") return root;
	for (const child of root.children ?? []) {
		const page = findPage(child);
		if (page) return page;
	}
}

// Omit browser chrome, hidden widgets and password values. Keep labels and state.
export function desktop(root: Node, register: Register, filter = "") {
	const lines: string[] = [];
	function visit(node: Node) {
		const { role, name, ref_id: id, states = [] } = node;
		if (hidden(node)) return;
		if ((name || id) && role !== "group") {
			const line = [role === "unknown" ? "text" : role, name, node.value, ...states]
				.filter(Boolean)
				.join(" ")
				.replace(/[\r\n]/g, " ");
			const safe = redact(line);
			const ref = id && safe === line ? `${register({ id, role, web: false })} ` : "";
			lines.push((ref + safe).slice(0, 400));
		}
		for (const child of node.children ?? []) visit(child);
	}
	visit(findPage(root) ?? root);
	return limit(lines.join("\n"), filter);
}

function limit(text: string, filter: string) {
	const clean = redact(text);
	const lines = clean.split("\n");
	const query = filter.toLowerCase();
	const found = query
		? lines
				.filter((_line, i) => lines.slice(Math.max(0, i - 1), i + 2).some((l) => l.toLowerCase().includes(query)))
				.join("\n")
		: clean;
	if (!found) return "No matching elements";
	return found.length > 4000 ? `${found.slice(0, 3950)}\n[truncated, use find TEXT]` : found;
}

export function browser(
	data: { snapshot: string; refs?: Record<string, { role: string }> },
	register: Register,
	filter = "",
	compact = false,
) {
	const ids = new Map<string, string>();
	for (const [id, info] of Object.entries(data.refs ?? {}))
		ids.set(id, register({ id: `@${id}`, role: info.role, web: true }));
	const text = data.snapshot
		.replace(/\[ref=(e\d+)\]/g, (_, id) => ids.get(id) ?? "")
		.replace(/, ref=(e\d+)\]/g, (_, id) => `] ${ids.get(id) ?? ""}`);
	if (!compact) return limit(text, filter);
	const controls = redact(text)
		.split("\n")
		.filter((l) => l.includes("#"))
		.map((l) => l.replace(/^\s*- (?:link )?/, ""));
	// Pagination often sits between the main list and a long footer.
	const navigation = (line: string) =>
		Number(/"\s*(next|previous|back|forward|older|newer|load more|continue)\b/i.test(line));
	controls.sort((a, b) => navigation(b) - navigation(a));
	return controls.length > 23
		? [...controls.slice(0, 16), "[more controls, use find TEXT]", ...controls.slice(-7)].join("\n").slice(0, 1600)
		: controls.join("\n").slice(0, 1600);
}
