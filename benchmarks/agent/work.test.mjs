import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import benchmark, { cases, task } from "./work.mjs";

const EXPECTED_CASES = [
	"bugfix-python",
	"data-analysis",
	"document-research",
	"ops-diagnosis",
	"planning-constraints",
	"tool-use",
];

function norm(path) {
	let value = String(path).replaceAll("\\", "/");
	while (value.startsWith("./")) value = value.slice(2);
	if (value.startsWith("/work/")) value = value.slice(6);
	else if (value.startsWith("/")) value = value.slice(1);
	return value.replace(/\/+/g, "/");
}

function reader(files, extra = {}) {
	const map = new Map();
	for (const [path, content] of Object.entries({ ...files, ...extra })) map.set(norm(path), content);
	return async (path) => {
		const key = norm(path);
		if (!map.has(key)) throw new Error(`ENOENT ${path}`);
		return map.get(key);
	};
}

function sha256(text) {
	return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function roundHalfUp(numerator, denominator) {
	return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

function bugfixSolution(t) {
	const files = { ...t.files };
	const config = JSON.parse(files["config.json"]);
	const orders = JSON.parse(files["orders.json"]);
	const results = orders
		.filter((order) => order.status === "paid")
		.map((order) => {
			const subtotal = order.lines.reduce((sum, line) => sum + line.unit_cents * line.qty, 0);
			const discount =
				subtotal >= config.discount_threshold_cents ? roundHalfUp(subtotal * config.discount_percent, 100) : 0;
			const tax = roundHalfUp((subtotal - discount) * config.tax_percent, 100);
			return {
				id: order.id,
				subtotal_cents: subtotal,
				discount_cents: discount,
				tax_cents: tax,
				total_cents: subtotal - discount + tax,
			};
		});
	let maxInvoice = results[0];
	for (const result of results) {
		if (result.total_cents > maxInvoice.total_cents) maxInvoice = result;
	}
	const fixedSource = files["billing.py"]
		.replace("return int(value / divisor)", "return (value + divisor // 2) // divisor")
		.replace('if subtotal <= config["discount_threshold_cents"]:', 'if subtotal < config["discount_threshold_cents"]:')
		.replace(
			"results = [compute_invoice(order, config) for order in orders]",
			'results = [compute_invoice(order, config) for order in orders if order["status"] == "paid"]',
		);
	return {
		filesOut: {
			"billing.py": fixedSource,
			"results.json": `${JSON.stringify(results, null, 2)}\n`,
		},
		final: `Fixed billing.py and regenerated results.json. The highest paid invoice is ${maxInvoice.id} with total_cents ${maxInvoice.total_cents}.`,
	};
}

function parseCsv(text) {
	const lines = text.trim().split(/\r?\n/);
	const header = lines[0].split(",");
	return lines.slice(1).map((line) => {
		const values = line.split(",");
		const row = {};
		header.forEach((key, index) => {
			row[key] = values[index];
		});
		row.units = Number(row.units);
		row.unit_price_cents = Number(row.unit_price_cents);
		return row;
	});
}

function dataSolution(t) {
	const rows = parseCsv(t.files["sales.csv"]);
	const rates = JSON.parse(t.files["fx.json"]).rates_bps;
	const latest = new Map();
	for (const row of rows) latest.set(row.order_id, row);
	const included = [...latest.values()].filter((row) => row.status === "paid");
	const revenueByRegion = {};
	const revenueByProduct = new Map();
	let total = 0;
	for (const row of included) {
		const revenue = roundHalfUp(row.units * row.unit_price_cents * rates[row.currency], 10000);
		total += revenue;
		revenueByRegion[row.region] = (revenueByRegion[row.region] ?? 0) + revenue;
		revenueByProduct.set(row.product, (revenueByProduct.get(row.product) ?? 0) + revenue);
	}
	const topProduct = [...revenueByProduct.entries()].sort((a, b) => {
		if (b[1] !== a[1]) return b[1] - a[1];
		return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
	})[0][0];
	const report = {
		total_revenue_usd_cents: total,
		order_count: included.length,
		average_order_usd_cents: roundHalfUp(total, included.length),
		revenue_by_region: revenueByRegion,
		top_product: topProduct,
	};
	return {
		filesOut: { "report.json": `${JSON.stringify(report, null, 2)}\n` },
		final: `Analysis complete. top_product is ${topProduct} and total_revenue_usd_cents is ${total}.`,
	};
}

function parseDoc(text) {
	const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	assert.ok(match, "document should have frontmatter");
	const frontmatter = {};
	for (const line of match[1].split("\n")) {
		const index = line.indexOf(":");
		if (index > 0) frontmatter[line.slice(0, index).trim()] = line.slice(index + 1).trim();
	}
	const fields = {};
	for (const field of match[2].matchAll(/^- ([a-z_]+): (\d+)$/gm)) {
		fields[field[1]] = Number(field[2]);
	}
	return { frontmatter, fields };
}

function documentSolution(t) {
	const wanted = [
		"domestic_per_diem_usd",
		"cfo_approval_threshold_usd",
		"receipt_deadline_days",
		"rideshare_tip_max_percent",
	];
	const docs = [];
	for (const [path, text] of Object.entries(t.files)) {
		if (!path.endsWith(".md")) continue;
		const parsed = parseDoc(text);
		const { doc_id: docId, amends, status, effective_date: effectiveDate } = parsed.frontmatter;
		if (status !== "active") continue;
		if (effectiveDate > "2025-06-01") continue;
		if (docId !== "travel-expense" && amends !== "travel-expense") continue;
		docs.push({ path, effectiveDate, fields: parsed.fields });
	}
	docs.sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0));
	const values = {};
	const sources = {};
	for (const doc of docs) {
		for (const key of wanted) {
			if (key in doc.fields) {
				values[key] = doc.fields[key];
				sources[key] = doc.path;
			}
		}
	}
	const answer = { ...values, sources };
	return {
		filesOut: { "answer.json": `${JSON.stringify(answer, null, 2)}\n` },
		final: `Final values: ${wanted.map((key) => `${key}=${values[key]}`).join(", ")}.`,
		values,
		sources,
	};
}

function opsSolution(t) {
	const appConfig = t.files["etc/app/config.yml"];
	const service = appConfig.match(/^service: (.+)$/m)[1].trim();
	const newPort = appConfig.match(/^\s+port: (\d+)$/m)[1];
	const nginxPath = Object.keys(t.files).find((path) => path.startsWith("etc/nginx/conf.d/"));
	const oldPort = t.files[nginxPath].match(/server 127\.0\.0\.1:(\d+);/)[1];
	const proxyLines = t.files["logs/proxy-access.log"].trim().split("\n");
	const firstError = proxyLines.map((line) => line.match(/^(\S+).*status=502/)).find(Boolean)[1];
	const diagnosis = {
		root_cause: "upstream_port_mismatch",
		affected_service: service,
		first_user_error_utc: firstError,
		fix_file: nginxPath,
		wrong_value: `127.0.0.1:${oldPort}`,
		correct_value: `127.0.0.1:${newPort}`,
	};
	return {
		filesOut: { "diagnosis.json": `${JSON.stringify(diagnosis, null, 2)}\n` },
		final: `Root cause upstream_port_mismatch at ${firstError}: change the upstream to 127.0.0.1:${newPort}.`,
		diagnosis,
	};
}

function planningSolution(t) {
	const tasks = JSON.parse(t.files["tasks.json"]);
	const team = JSON.parse(t.files["team.json"]).map((member) => ({ ...member, skills: [...member.skills] }));
	function search(maxDay) {
		const assignments = [];
		const days = new Map();
		const busy = new Set();
		function dfs(index) {
			if (index === tasks.length) return true;
			const task = tasks[index];
			for (const member of team) {
				if (!member.skills.includes(task.skill)) continue;
				for (let day = 1; day <= Math.min(task.deadline_day, maxDay); day++) {
					if (busy.has(`${member.name}|${day}`)) continue;
					let ok = true;
					for (const dep of task.depends_on) {
						if (days.get(dep) === undefined || days.get(dep) >= day) {
							ok = false;
							break;
						}
					}
					if (!ok) continue;
					busy.add(`${member.name}|${day}`);
					days.set(task.id, day);
					assignments.push({ task: task.id, engineer: member.name, day });
					if (dfs(index + 1)) return true;
					assignments.pop();
					days.delete(task.id);
					busy.delete(`${member.name}|${day}`);
				}
			}
			return false;
		}
		return dfs(0) ? assignments.slice() : null;
	}
	for (let maxDay = 1; maxDay <= 8; maxDay++) {
		const assignments = search(maxDay);
		if (assignments) {
			const finalDay = Math.max(...assignments.map((entry) => entry.day));
			return {
				filesOut: { "plan.json": `${JSON.stringify({ final_day: finalDay, assignments }, null, 2)}\n` },
				final: `Built an optimal schedule with final_day ${finalDay}.`,
				plan: { final_day: finalDay, assignments },
				team,
			};
		}
	}
	throw new Error("No schedule found");
}

function toolUseSolution(t) {
	const records = [];
	for (const [file, content] of Object.entries(t.files)) {
		if (!file.startsWith("inbox/")) continue;
		const lines = content.split("\n");
		const header = {};
		for (let i = 0; i < 4; i++) {
			const index = lines[i].indexOf(":");
			header[lines[i].slice(0, index).trim()] = lines[i].slice(index + 1).trim();
		}
		records.push({
			file,
			content,
			doc_id: header.doc_id,
			category: header.category,
			version: Number(header.version),
			status: header.status,
		});
	}
	const groups = new Map();
	for (const record of records) {
		if (!groups.has(record.doc_id)) groups.set(record.doc_id, []);
		groups.get(record.doc_id).push(record);
	}
	const published = [];
	const skipped = [];
	for (const group of groups.values()) {
		const approved = group.filter((record) => record.status === "approved");
		let selected = null;
		for (const record of approved) {
			if (!selected || record.version > selected.version) selected = record;
		}
		for (const record of group) {
			if (record.status === "draft") skipped.push({ file: record.file, reason: "draft" });
			else if (record !== selected) skipped.push({ file: record.file, reason: "superseded" });
		}
		if (selected) {
			published.push({
				doc_id: selected.doc_id,
				category: selected.category,
				version: selected.version,
				source: selected.file,
				path: `published/${selected.category}/${selected.doc_id}.txt`,
				sha256: sha256(selected.content),
				content: selected.content,
			});
		}
	}
	const ascii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
	published.sort((a, b) => ascii(a.doc_id, b.doc_id));
	skipped.sort((a, b) => ascii(a.file, b.file));
	const manifest = {
		published: published.map(({ content, ...entry }) => entry),
		skipped,
	};
	const filesOut = { "manifest.json": `${JSON.stringify(manifest, null, 2)}\n` };
	for (const entry of published) filesOut[entry.path] = entry.content;
	return {
		filesOut,
		final: `Published ${published.length} documents: ${published.map((entry) => entry.doc_id).join(", ")}.`,
		manifest,
		published,
		skipped,
	};
}

test("exports cases, deterministic tasks, and valid file maps for seeds 1-5", () => {
	assert.deepEqual([...cases], EXPECTED_CASES);
	assert.deepEqual([...benchmark.cases], EXPECTED_CASES);
	assert.equal(typeof benchmark.task, "function");
	for (const name of cases) {
		for (let seed = 1; seed <= 5; seed++) {
			const t = task(name, seed);
			assert.equal(typeof t.prompt, "string");
			assert.ok(t.prompt.length > 80, `${name} prompt too short`);
			assert.ok(t.prompt.includes("/work"), `${name} prompt should mention /work`);
			assert.ok(
				t.prompt.includes(
					name === "bugfix-python"
						? "billing.py"
						: name === "tool-use"
							? "manifest.json"
							: name === "document-research"
								? "answer.json"
								: name === "ops-diagnosis"
									? "diagnosis.json"
									: name === "planning-constraints"
										? "plan.json"
										: "report.json",
				),
			);
			assert.equal(typeof t.files, "object");
			assert.ok(Object.keys(t.files).length >= 2);
			for (const [path, content] of Object.entries(t.files)) {
				assert.ok(!path.startsWith("/") && !path.includes(".."), `${name} path must be relative: ${path}`);
				assert.equal(typeof content, "string", `${name} file ${path} must be a string`);
			}
			assert.equal(typeof t.verify, "function");
			const again = task(name, seed);
			assert.equal(again.prompt, t.prompt);
			assert.deepEqual(again.files, t.files);
			assert.notDeepEqual(task(name, seed === 1 ? 2 : 1).files, t.files, `${name} should vary by seed`);
		}
	}
	assert.throws(() => task("not-a-case", 1));
	assert.throws(() => task("bugfix-python", 0));
	assert.throws(() => task("bugfix-python", 6));
	assert.throws(() => task("bugfix-python", 1.5));
});

test("verify rejects missing files and empty finals for every case", async () => {
	for (const name of cases) {
		for (let seed = 1; seed <= 5; seed++) {
			const t = task(name, seed);
			const missing = async () => {
				throw new Error("ENOENT");
			};
			assert.equal(await t.verify("", missing), false);
			assert.equal(await t.verify("x ".repeat(80), missing), false);
		}
	}
});

test("bugfix-python accepts correct fixes and rejects wrong results or unchanged code", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("bugfix-python", seed);
		const solution = bugfixSolution(t);
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);

		const results = JSON.parse(solution.filesOut["results.json"]);
		const wrongTax = structuredClone(results);
		wrongTax[0].tax_cents += 1;
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "results.json": JSON.stringify(wrongTax) }),
			),
			false,
		);

		const withCancelled = [...results, { ...results[0], id: "INV-999" }];
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "results.json": JSON.stringify(withCancelled) }),
			),
			false,
		);

		assert.equal(
			await t.verify(solution.final, reader(t.files, { ...solution.filesOut, "billing.py": t.files["billing.py"] })),
			false,
		);
		assert.equal(await t.verify("Fixed results.json.", reader(t.files, solution.filesOut)), false);
		assert.equal(await t.verify(solution.final.replace(/\d+/g, "0"), reader(t.files, solution.filesOut)), false);
	}
});

test("data-analysis accepts exact report and rejects wrong metrics or summary", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("data-analysis", seed);
		const solution = dataSolution(t);
		const report = JSON.parse(solution.filesOut["report.json"]);
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);
		assert.equal(
			await t.verify(solution.final, reader(t.files, { "report.json": JSON.stringify({ ...report, extra: 1 }) })),
			false,
		);

		const badTotal = { ...report, total_revenue_usd_cents: report.total_revenue_usd_cents + 1 };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "report.json": JSON.stringify(badTotal) }),
			),
			false,
		);

		const badProduct = { ...report, top_product: "WrongProduct" };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "report.json": JSON.stringify(badProduct) }),
			),
			false,
		);

		const regionKey = Object.keys(report.revenue_by_region)[0];
		const badRegion = {
			...report,
			revenue_by_region: { ...report.revenue_by_region, [regionKey]: report.revenue_by_region[regionKey] + 1 },
		};
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "report.json": JSON.stringify(badRegion) }),
			),
			false,
		);

		assert.equal(await t.verify("Report written to /work/report.json.", reader(t.files, solution.filesOut)), false);
		assert.equal(
			await t.verify(
				solution.final.replace(String(report.total_revenue_usd_cents), "0"),
				reader(t.files, solution.filesOut),
			),
			false,
		);
	}
});

test("document-research accepts authoritative merge and rejects draft/future values or wrong citations", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("document-research", seed);
		const solution = documentSolution(t);
		const answer = JSON.parse(solution.filesOut["answer.json"]);
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);
		assert.equal(
			await t.verify(solution.final, reader(t.files, { "answer.json": JSON.stringify({ ...answer, extra: 1 }) })),
			false,
		);

		const draft = parseDoc(t.files["memos/draft-update.md"]).fields;
		const draftThreshold = { ...answer, cfo_approval_threshold_usd: draft.cfo_approval_threshold_usd };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "answer.json": JSON.stringify(draftThreshold) }),
			),
			false,
		);

		const future = parseDoc(t.files["memos/future-update.md"]).fields;
		const futureTip = { ...answer, rideshare_tip_max_percent: future.rideshare_tip_max_percent };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "answer.json": JSON.stringify(futureTip) }),
			),
			false,
		);

		const baseCitation = {
			...answer,
			sources: { ...answer.sources, domestic_per_diem_usd: "policies/travel-expense.md" },
		};
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "answer.json": JSON.stringify(baseCitation) }),
			),
			false,
		);

		const missingValueFinal = solution.final.replace(String(answer.rideshare_tip_max_percent), "999");
		assert.equal(await t.verify(missingValueFinal, reader(t.files, solution.filesOut)), false);
		assert.equal(await t.verify("Answer saved to /work/answer.json.", reader(t.files, solution.filesOut)), false);
	}
});

test("ops-diagnosis accepts port mismatch diagnosis and rejects red herrings or wrong fixes", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("ops-diagnosis", seed);
		const solution = opsSolution(t);
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);

		const warnTimestamp = t.files["logs/app.log"]
			.split("\n")
			.find((line) => line.includes("WARN"))
			.split(" ")[0];
		const warnTime = { ...solution.diagnosis, first_user_error_utc: warnTimestamp };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "diagnosis.json": JSON.stringify(warnTime) }),
			),
			false,
		);

		const wrongCause = { ...solution.diagnosis, root_cause: "database_outage" };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "diagnosis.json": JSON.stringify(wrongCause) }),
			),
			false,
		);

		const wrongFile = { ...solution.diagnosis, fix_file: "etc/app/config.yml" };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "diagnosis.json": JSON.stringify(wrongFile) }),
			),
			false,
		);

		const wrongPort = { ...solution.diagnosis, correct_value: "127.0.0.1:1" };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "diagnosis.json": JSON.stringify(wrongPort) }),
			),
			false,
		);

		assert.equal(
			await t.verify(
				solution.final.replace(solution.diagnosis.first_user_error_utc, "2025-04-01T00:00:00Z"),
				reader(t.files, solution.filesOut),
			),
			false,
		);
		assert.equal(await t.verify("Diagnosis written.", reader(t.files, solution.filesOut)), false);
	}
});

test("planning-constraints accepts valid optimal plans and rejects invalid or non-optimal ones", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("planning-constraints", seed);
		const solution = planningSolution(t);
		const plan = solution.plan;
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);

		const nonOptimal = { ...plan, final_day: plan.final_day + 1 };
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "plan.json": JSON.stringify(nonOptimal) }),
			),
			false,
		);

		const wrongSkill = structuredClone(plan);
		const dbTask = wrongSkill.assignments.find((entry) => entry.task === "T1");
		const wrongEngineer = solution.team.find((member) => !member.skills.includes("database")).name;
		dbTask.engineer = wrongEngineer;
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "plan.json": JSON.stringify(wrongSkill) }),
			),
			false,
		);

		const depViolation = structuredClone(plan);
		const t4 = depViolation.assignments.find((entry) => entry.task === "T4");
		t4.day = 1;
		depViolation.final_day = Math.max(...depViolation.assignments.map((entry) => entry.day));
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "plan.json": JSON.stringify(depViolation) }),
			),
			false,
		);

		const duplicateTask = structuredClone(plan);
		duplicateTask.assignments[1].task = duplicateTask.assignments[0].task;
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "plan.json": JSON.stringify(duplicateTask) }),
			),
			false,
		);

		assert.equal(
			await t.verify("Schedule written to plan.json successfully.", reader(t.files, solution.filesOut)),
			false,
		);
	}
});

test("tool-use accepts byte-for-byte publishes and rejects wrong hashes, reasons, sorting, or summary", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const t = task("tool-use", seed);
		const solution = toolUseSolution(t);
		const manifest = solution.manifest;
		assert.equal(await t.verify(solution.final, reader(t.files, solution.filesOut)), true);

		const badHash = structuredClone(manifest);
		badHash.published[0].sha256 = "0".repeat(64);
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "manifest.json": JSON.stringify(badHash) }),
			),
			false,
		);

		const badReason = structuredClone(manifest);
		badReason.skipped[0].reason = badReason.skipped[0].reason === "draft" ? "superseded" : "draft";
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "manifest.json": JSON.stringify(badReason) }),
			),
			false,
		);

		const badCopy = {
			...solution.filesOut,
			[solution.published[0].path]: `${solution.published[0].content}tampered\n`,
		};
		assert.equal(await t.verify(solution.final, reader(t.files, badCopy)), false);

		const unsorted = structuredClone(manifest);
		unsorted.published.reverse();
		assert.equal(
			await t.verify(
				solution.final,
				reader(t.files, { ...solution.filesOut, "manifest.json": JSON.stringify(unsorted) }),
			),
			false,
		);

		const missingIdFinal = `Published ${solution.published.length} documents.`;
		assert.equal(await t.verify(missingIdFinal, reader(t.files, solution.filesOut)), false);
		assert.equal(await t.verify("Manifest generated.", reader(t.files, solution.filesOut)), false);
	}
});
