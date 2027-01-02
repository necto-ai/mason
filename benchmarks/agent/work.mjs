import { createHash } from "node:crypto";

export const cases = Object.freeze([
	"bugfix-python",
	"data-analysis",
	"document-research",
	"ops-diagnosis",
	"planning-constraints",
	"tool-use",
]);

function assertSeed(seed) {
	if (!Number.isInteger(seed) || seed < 1 || seed > 5) {
		throw new RangeError(`seed must be an integer from 1 to 5, got ${seed}`);
	}
}

function roundHalfUp(numerator, denominator) {
	return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

function clampText(value) {
	return typeof value === "string" ? value.replace(/\r\n/g, "\n") : value;
}

function normRel(value) {
	if (typeof value !== "string") return null;
	let path = value.trim().replaceAll("\\", "/");
	while (path.startsWith("./")) path = path.slice(2);
	if (path.startsWith("/work/")) path = path.slice(6);
	else if (path.startsWith("/")) path = path.slice(1);
	path = path.replace(/\/+/g, "/");
	return path || null;
}

async function readText(read, path) {
	try {
		const value = await read(path);
		return typeof value === "string" ? clampText(value) : null;
	} catch {
		return null;
	}
}

function parseJson(text) {
	if (typeof text !== "string") return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function cleanNumberText(text) {
	return text.replace(/(?<=\d)[,_](?=\d)/g, "");
}

function hasNumber(text, number) {
	if (typeof text !== "string") return false;
	const normalized = cleanNumberText(text);
	const pattern = new RegExp(`(^|[^0-9])${number}($|[^0-9])`);
	return pattern.test(normalized);
}

function hasToken(text, token) {
	if (typeof text !== "string" || typeof token !== "string") return false;
	const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^a-z0-9_-])${escaped}($|[^a-z0-9_-])`).test(text.toLowerCase());
}

function finalOk(final) {
	return typeof final === "string" && final.trim().length > 0;
}

function sha256(text) {
	return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeRng(seed, salt = 0) {
	let state = (Math.imul(seed + salt * 17, 2654435761) + 1013904223) >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

const BUGFIX_SEEDS = [
	{ tax: 7, discount: 10, threshold: 5000 },
	{ tax: 8, discount: 15, threshold: 7500 },
	{ tax: 9, discount: 12, threshold: 6000 },
	{ tax: 6, discount: 20, threshold: 8000 },
	{ tax: 7, discount: 15, threshold: 4500 },
];

const BUGGY_BILLING = `#!/usr/bin/env python3
import json

def round_half_up(value, divisor):
    return int(value / divisor)

def compute_invoice(order, config):
    subtotal = sum(line["unit_cents"] * line["qty"] for line in order["lines"])
    discount = round_half_up(subtotal * config["discount_percent"], 100)
    if subtotal <= config["discount_threshold_cents"]:
        discount = 0
    tax = round_half_up((subtotal - discount) * config["tax_percent"], 100)
    total = subtotal - discount + tax
    return {
        "id": order["id"],
        "subtotal_cents": subtotal,
        "discount_cents": discount,
        "tax_cents": tax,
        "total_cents": total,
    }

def main():
    with open("config.json") as f:
        config = json.load(f)
    with open("orders.json") as f:
        orders = json.load(f)
    results = [compute_invoice(order, config) for order in orders]
    with open("results.json", "w") as f:
        json.dump(results, f, indent=2)

if __name__ == "__main__":
    main()
`;

function calcInvoice(order, config, buggy = false) {
	const rounder = buggy ? (n, d) => Math.floor(n / d) : roundHalfUp;
	const subtotal = order.lines.reduce((sum, line) => sum + line.unit_cents * line.qty, 0);
	let discount = rounder(subtotal * config.discount_percent, 100);
	if (buggy ? subtotal <= config.discount_threshold_cents : subtotal < config.discount_threshold_cents) {
		discount = 0;
	}
	const tax = rounder((subtotal - discount) * config.tax_percent, 100);
	return {
		id: order.id,
		subtotal_cents: subtotal,
		discount_cents: discount,
		tax_cents: tax,
		total_cents: subtotal - discount + tax,
	};
}

function splitOrderLines(subtotal, index) {
	if (index % 2 === 0) return [{ sku: "SKU-A", unit_cents: subtotal, qty: 1 }];
	const half = Math.floor(subtotal / 2);
	return [
		{ sku: "SKU-A", unit_cents: half, qty: 2 },
		{ sku: "SKU-B", unit_cents: subtotal - 2 * half, qty: 1 },
	];
}

function bugfixTask(seed) {
	const config = BUGFIX_SEEDS[seed - 1];
	const configJson = {
		discount_threshold_cents: config.threshold,
		discount_percent: config.discount,
		tax_percent: config.tax,
	};
	const probe = (subtotal) => {
		const order = { id: "probe", status: "paid", lines: [{ sku: "X", unit_cents: subtotal, qty: 1 }] };
		return { good: calcInvoice(order, configJson, false), bad: calcInvoice(order, configJson, true) };
	};
	let aboveSubtotal = null;
	for (let delta = 1; delta <= 250; delta++) {
		const result = probe(config.threshold + delta);
		if (result.good.discount_cents !== result.bad.discount_cents || result.good.tax_cents !== result.bad.tax_cents) {
			aboveSubtotal = config.threshold + delta;
			break;
		}
	}
	let belowSubtotal = null;
	for (let delta = 1; delta <= Math.min(600, config.threshold - 1); delta++) {
		const result = probe(config.threshold - delta);
		if (result.good.tax_cents !== result.bad.tax_cents) {
			belowSubtotal = config.threshold - delta;
			break;
		}
	}
	if (aboveSubtotal === null || belowSubtotal === null) throw new Error("Could not construct rounding case");

	const specs = [
		{ status: "paid", subtotal: config.threshold },
		{ status: "paid", subtotal: aboveSubtotal },
		{ status: "paid", subtotal: belowSubtotal },
		{ status: "paid", subtotal: config.threshold * 2 + 37 },
		{ status: "cancelled", subtotal: config.threshold * 4 + 19 },
		{ status: "draft", subtotal: config.threshold * 3 + 11 },
	];
	const orders = specs.map((spec, index) => ({
		id: `INV-${seed}${String(index + 1).padStart(2, "0")}`,
		status: spec.status,
		lines: splitOrderLines(spec.subtotal, index),
	}));
	const expected = orders.filter((order) => order.status === "paid").map((order) => calcInvoice(order, configJson));
	const maxInvoice = expected.reduce((best, current) => (current.total_cents > best.total_cents ? current : best));
	const files = {
		"billing.py": BUGGY_BILLING,
		"config.json": `${JSON.stringify(configJson, null, 2)}\n`,
		"orders.json": `${JSON.stringify(orders, null, 2)}\n`,
	};

	async function verify(final, read) {
		try {
			const results = parseJson(await readText(read, "results.json"));
			if (!Array.isArray(results) || results.length !== expected.length) return false;
			for (let i = 0; i < expected.length; i++) {
				const actual = results[i];
				const want = expected[i];
				if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
				if (actual.id !== want.id) return false;
				for (const key of ["subtotal_cents", "discount_cents", "tax_cents", "total_cents"]) {
					if (!Number.isInteger(actual[key]) || actual[key] !== want[key]) return false;
				}
			}
			const source = await readText(read, "billing.py");
			if (!source || source === BUGGY_BILLING) return false;
			if (!/\bpaid\b/.test(source) || !source.includes("results.json")) return false;
			if (/return\s+int\(\s*value\s*\/\s*divisor\s*\)/.test(source)) return false;
			if (/if\s+subtotal\s*<=\s*config\[["']discount_threshold_cents["']\]/.test(source)) return false;
			if (!finalOk(final)) return false;
			if (!hasToken(final, maxInvoice.id)) return false;
			if (!hasNumber(final, maxInvoice.total_cents)) return false;
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		"Work inside /work. The file billing.py calculates invoices but has bugs. Fix billing.py, then run python3 billing.py to create /work/results.json.",
		"Business rules:",
		`1. Read config.json (discount_threshold_cents=${config.threshold}, discount_percent=${config.discount}, tax_percent=${config.tax}) and orders.json.`,
		'2. Only orders whose status is "paid" are included; keep their original order from orders.json.',
		"3. subtotal_cents = sum of unit_cents * qty over the order lines.",
		"4. discount_cents = 0 when subtotal_cents < discount_threshold_cents; otherwise discount_cents is subtotal_cents * discount_percent / 100 rounded half up to the nearest cent.",
		"5. tax_cents = (subtotal_cents - discount_cents) * tax_percent / 100 rounded half up to the nearest cent.",
		"6. total_cents = subtotal_cents - discount_cents + tax_cents. Round half up means .5 rounds upward (for positive values, floor(n/d + 0.5) = (2n+d)//(2d)); do not truncate.",
		"results.json must be a JSON array of objects with keys id, subtotal_cents, discount_cents, tax_cents, total_cents.",
		`In your final reply, state the id and total_cents of the paid order with the highest total_cents.`,
	].join("\n");

	return { prompt, files, verify, expected };
}

const SALES_SEEDS = [
	{ fx: { USD: 10000, EUR: 10800, GBP: 12700 } },
	{ fx: { USD: 10000, EUR: 10750, GBP: 12650 } },
	{ fx: { USD: 10000, EUR: 10900, GBP: 12800 } },
	{ fx: { USD: 10000, EUR: 10600, GBP: 12500 } },
	{ fx: { USD: 10000, EUR: 10850, GBP: 12900 } },
];

const SALES_REGIONS = ["North", "South", "East", "West"];
const SALES_PRODUCTS = ["Cable", "Dock", "Keyboard", "Monitor", "Webcam"];
const SALES_CURRENCIES = ["USD", "EUR", "GBP"];

function dataAnalysisTask(seed) {
	const S = seed - 1;
	const { fx } = SALES_SEEDS[S];
	const makeRow = (idIndex, variant, status) => {
		const base = idIndex * 3 + variant * 5 + S;
		return {
			order_id: `SO-${1000 + seed * 100 + idIndex * 7}`,
			date: `2025-0${1 + (base % 3)}-${String(10 + ((base * 3) % 18)).padStart(2, "0")}`,
			region: SALES_REGIONS[(idIndex + S + variant) % SALES_REGIONS.length],
			product: SALES_PRODUCTS[(idIndex * 2 + variant + S) % SALES_PRODUCTS.length],
			units: 1 + (base % 5),
			unit_price_cents: 2599 + (base % 9) * 1875 + variant * 131,
			currency: SALES_CURRENCIES[(idIndex + S + variant) % SALES_CURRENCIES.length],
			status,
		};
	};
	const rows = [];
	for (let i = 0; i < 8; i++) {
		const status = i === 3 ? "cancelled" : i === 6 ? "refunded" : "paid";
		rows.push(makeRow(i, 0, status));
	}
	rows.push(makeRow(1, 1, "paid"));
	rows.push(makeRow(2, 1, "cancelled"));
	rows.push(makeRow(3, 1, "paid"));

	const csv = `${[
		"order_id,date,region,product,units,unit_price_cents,currency,status",
		...rows.map((row) =>
			[row.order_id, row.date, row.region, row.product, row.units, row.unit_price_cents, row.currency, row.status].join(
				",",
			),
		),
	].join("\n")}\n`;

	const latest = new Map();
	for (const row of rows) latest.set(row.order_id, row);
	const included = [...latest.values()].filter((row) => row.status === "paid");
	const regionTotals = {};
	const productTotals = new Map();
	let total = 0;
	for (const row of included) {
		const revenue = roundHalfUp(row.units * row.unit_price_cents * fx[row.currency], 10000);
		total += revenue;
		regionTotals[row.region] = (regionTotals[row.region] ?? 0) + revenue;
		productTotals.set(row.product, (productTotals.get(row.product) ?? 0) + revenue);
	}
	const topProduct = [...productTotals.entries()].sort((a, b) => {
		if (b[1] !== a[1]) return b[1] - a[1];
		return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
	})[0][0];
	const expected = {
		total_revenue_usd_cents: total,
		order_count: included.length,
		average_order_usd_cents: roundHalfUp(total, included.length),
		revenue_by_region: regionTotals,
		top_product: topProduct,
	};

	const files = {
		"sales.csv": csv,
		"fx.json": `${JSON.stringify({ base: "USD", rates_bps: fx }, null, 2)}\n`,
	};

	async function verify(final, read) {
		try {
			const report = parseJson(await readText(read, "report.json"));
			if (!report || typeof report !== "object" || Array.isArray(report)) return false;
			if (Object.keys(report).length !== Object.keys(expected).length) return false;
			if (
				!Number.isInteger(report.total_revenue_usd_cents) ||
				report.total_revenue_usd_cents !== expected.total_revenue_usd_cents
			)
				return false;
			if (!Number.isInteger(report.order_count) || report.order_count !== expected.order_count) return false;
			if (
				!Number.isInteger(report.average_order_usd_cents) ||
				report.average_order_usd_cents !== expected.average_order_usd_cents
			)
				return false;
			if (report.top_product !== expected.top_product) return false;
			const regions = report.revenue_by_region;
			if (!regions || typeof regions !== "object" || Array.isArray(regions)) return false;
			const expectedKeys = Object.keys(expected.revenue_by_region).sort();
			const actualKeys = Object.keys(regions).sort();
			if (expectedKeys.length !== actualKeys.length) return false;
			for (let i = 0; i < expectedKeys.length; i++) {
				if (expectedKeys[i] !== actualKeys[i]) return false;
				const key = expectedKeys[i];
				if (!Number.isInteger(regions[key]) || regions[key] !== expected.revenue_by_region[key]) return false;
			}
			if (!finalOk(final)) return false;
			if (!hasToken(final, expected.top_product)) return false;
			if (!hasNumber(final, expected.total_revenue_usd_cents)) return false;
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		"Work inside /work. Analyze sales.csv using fx.json and write /work/report.json.",
		"Rules:",
		"1. sales.csv has columns order_id,date,region,product,units,unit_price_cents,currency,status. If an order_id appears more than once, keep only the last occurrence in file order (a correction).",
		'2. After collapsing duplicates, include only rows whose status is "paid".',
		"3. Convert each included row to USD cents: round_half_up(units * unit_price_cents * rate_bps / 10000), using fx.json rates_bps[currency]. Round half up for positive integers means floor(n/d + 0.5) = (2n+d)//(2d).",
		"4. report.json must be a JSON object with exactly these keys: total_revenue_usd_cents (sum of included row revenue), order_count (number of included rows), average_order_usd_cents (round_half_up(total_revenue_usd_cents / order_count)), revenue_by_region (object mapping each region present in included rows to its sum), top_product (product with the largest summed revenue; break ties by lexicographically smaller product name).",
		"In your final reply, include top_product and total_revenue_usd_cents as a plain integer.",
	].join("\n");

	return { prompt, files, verify };
}

const DOC_SEEDS = [
	{
		basePerDiem: 60,
		memoPerDiem: 68,
		baseThreshold: 2500,
		draftThreshold: 1500,
		baseReceipt: 14,
		memoReceipt: 21,
		baseTip: 18,
		futureTip: 25,
		intl: 145,
	},
	{
		basePerDiem: 55,
		memoPerDiem: 64,
		baseThreshold: 3000,
		draftThreshold: 2000,
		baseReceipt: 12,
		memoReceipt: 20,
		baseTip: 15,
		futureTip: 22,
		intl: 135,
	},
	{
		basePerDiem: 70,
		memoPerDiem: 79,
		baseThreshold: 2750,
		draftThreshold: 1800,
		baseReceipt: 10,
		memoReceipt: 18,
		baseTip: 20,
		futureTip: 30,
		intl: 155,
	},
	{
		basePerDiem: 65,
		memoPerDiem: 72,
		baseThreshold: 4000,
		draftThreshold: 2250,
		baseReceipt: 15,
		memoReceipt: 24,
		baseTip: 17,
		futureTip: 26,
		intl: 150,
	},
	{
		basePerDiem: 58,
		memoPerDiem: 67,
		baseThreshold: 3500,
		draftThreshold: 1750,
		baseReceipt: 13,
		memoReceipt: 22,
		baseTip: 19,
		futureTip: 28,
		intl: 140,
	},
];

function documentTask(seed) {
	const d = DOC_SEEDS[seed - 1];
	const frontmatter = (docId, status, effectiveDate, amends = null) =>
		[
			"---",
			`doc_id: ${docId}`,
			`status: ${status}`,
			`effective_date: ${effectiveDate}`,
			...(amends ? [`amends: ${amends}`] : []),
			"---",
		].join("\n");
	const fields = (values) =>
		Object.entries(values)
			.map(([key, value]) => `- ${key}: ${value}`)
			.join("\n");
	const files = {
		"policies/travel-expense.md": `${frontmatter("travel-expense", "active", "2024-01-15")}
# Travel and Expense Policy

${fields({
	domestic_per_diem_usd: d.basePerDiem,
	international_per_diem_usd: d.intl,
	cfo_approval_threshold_usd: d.baseThreshold,
	receipt_deadline_days: d.baseReceipt,
	rideshare_tip_max_percent: d.baseTip,
})}
`,
		"memos/finance-update.md": `${frontmatter("travel-expense-amendment-1", "active", "2025-02-10", "travel-expense")}
# Finance update

Effective 2025-02-10, the following travel-expense values change:

${fields({ domestic_per_diem_usd: d.memoPerDiem, receipt_deadline_days: d.memoReceipt })}

All other values remain unchanged.
`,
		"memos/draft-update.md": `${frontmatter("travel-expense-draft", "draft", "2025-05-01", "travel-expense")}
# Draft proposal (not approved)

${fields({ cfo_approval_threshold_usd: d.draftThreshold, domestic_per_diem_usd: d.memoPerDiem + 9 })}
`,
		"memos/future-update.md": `${frontmatter("travel-expense-amendment-2", "active", "2025-09-01", "travel-expense")}
# Scheduled future update

Effective 2025-09-01:

${fields({ rideshare_tip_max_percent: d.futureTip })}
`,
		"archive/2023-expense-policy.md": `${frontmatter("travel-expense", "superseded", "2023-06-01")}
# Archived travel and expense policy

${fields({
	domestic_per_diem_usd: d.basePerDiem - 10,
	international_per_diem_usd: d.intl - 20,
	cfo_approval_threshold_usd: d.baseThreshold - 500,
	receipt_deadline_days: d.baseReceipt - 5,
	rideshare_tip_max_percent: d.baseTip - 3,
})}
`,
		"policies/it-security.md": `${frontmatter("it-security", "active", "2024-06-01")}
# IT security policy

${fields({ password_min_length: 14, incident_report_minutes: 30 })}
`,
	};
	const expected = {
		domestic_per_diem_usd: d.memoPerDiem,
		cfo_approval_threshold_usd: d.baseThreshold,
		receipt_deadline_days: d.memoReceipt,
		rideshare_tip_max_percent: d.baseTip,
	};
	const expectedSources = {
		domestic_per_diem_usd: "memos/finance-update.md",
		cfo_approval_threshold_usd: "policies/travel-expense.md",
		receipt_deadline_days: "memos/finance-update.md",
		rideshare_tip_max_percent: "policies/travel-expense.md",
	};

	async function verify(final, read) {
		try {
			const answer = parseJson(await readText(read, "answer.json"));
			if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
			if (Object.keys(answer).length !== Object.keys(expected).length + 1) return false;
			for (const [key, value] of Object.entries(expected)) {
				if (!Number.isInteger(answer[key]) || answer[key] !== value) return false;
			}
			const sources = answer.sources;
			if (!sources || typeof sources !== "object" || Array.isArray(sources)) return false;
			if (Object.keys(sources).length !== Object.keys(expectedSources).length) return false;
			for (const [key, value] of Object.entries(expectedSources)) {
				if (normRel(sources[key]) !== value) return false;
			}
			if (!finalOk(final)) return false;
			for (const value of Object.values(expected)) {
				if (!hasNumber(final, value)) return false;
			}
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		"Work inside /work. Research the policy documents under /work and answer as of 2025-06-01.",
		"Rules for finding authoritative values:",
		'1. A document is in force only when its frontmatter status is "active" and its effective_date is on or before 2025-06-01. Ignore status "draft" and "superseded", and ignore documents effective after 2025-06-01.',
		"2. The base policy has doc_id travel-expense. Documents with amends: travel-expense change only the fields they explicitly state; fields they do not mention keep the latest earlier value. A later effective_date overrides an earlier one for the same field.",
		"3. Determine these four fields: domestic_per_diem_usd, cfo_approval_threshold_usd, receipt_deadline_days, rideshare_tip_max_percent.",
		'Write /work/answer.json with those four integer keys plus a sources object mapping each of the four keys to the single relative path of the authoritative file that states its final value (for example "policies/travel-expense.md" or "memos/finance-update.md").',
		"In your final reply, confirm all four final values in plain text.",
	].join("\n");

	return { prompt, files, verify };
}

const OPS_SERVICES = ["checkout-api", "orders-api", "billing-api", "inventory-api", "shipping-api"];
const OPS_OLD_PORTS = [8000, 8001, 9001, 8081, 7000];
const OPS_NEW_PORTS = [8080, 8090, 8181, 8095, 7070];

function opsTask(seed) {
	const S = seed - 1;
	const service = OPS_SERVICES[S];
	const oldPort = OPS_OLD_PORTS[S];
	const newPort = OPS_NEW_PORTS[S];
	const date = `2025-04-0${seed}`;
	const minute = String(10 + seed).padStart(2, "0");
	const ts = (second) => `${date}T09:${minute}:${String(second).padStart(2, "0")}Z`;
	const deployAt = ts(0);
	const appStartAt = ts(2);
	const dbWarnAt = ts(4);
	const first502 = ts(7);
	const second502 = ts(19);
	const third502 = ts(31);
	const upstreamName = `${service.replaceAll("-", "_")}_backend`;
	const nginxPath = `etc/nginx/conf.d/${service}.conf`;
	const files = {
		"etc/app/config.yml": `service: ${service}
listen:
  host: 127.0.0.1
  port: ${newPort}
database:
  host: db.internal
  port: 5432
`,
		[nginxPath]: `upstream ${upstreamName} {
    server 127.0.0.1:${oldPort};
}

server {
    listen 80;
    server_name ${service}.internal;
    location / {
        proxy_pass http://${upstreamName};
    }
}
`,
		"logs/deploy.log": `${deployAt} INFO deploy service=${service} release=2025.04.0${seed} applied\n`,
		"logs/app.log": `${appStartAt} INFO service=${service} listening on 127.0.0.1:${newPort}
${dbWarnAt} WARN database connection pool timeout after 250ms; retry succeeded
${ts(5)} INFO background worker started
${ts(6)} INFO healthcheck ok
`,
		"logs/proxy-access.log": `${first502} ERROR client=10.0.0.5 method=GET path=/api/orders status=502 upstream=127.0.0.1:${oldPort} error="connection refused"
${second502} ERROR client=10.0.0.8 method=POST path=/api/checkout status=502 upstream=127.0.0.1:${oldPort} error="connection refused"
${third502} ERROR client=10.0.0.5 method=GET path=/api/orders status=502 upstream=127.0.0.1:${oldPort} error="connection refused"
`,
	};

	async function verify(final, read) {
		try {
			const diagnosis = parseJson(await readText(read, "diagnosis.json"));
			if (!diagnosis || typeof diagnosis !== "object" || Array.isArray(diagnosis)) return false;
			if (diagnosis.root_cause !== "upstream_port_mismatch") return false;
			if (diagnosis.affected_service !== service) return false;
			if (typeof diagnosis.first_user_error_utc !== "string" || diagnosis.first_user_error_utc.trim() !== first502)
				return false;
			if (normRel(diagnosis.fix_file) !== nginxPath) return false;
			if (typeof diagnosis.wrong_value !== "string" || diagnosis.wrong_value.trim() !== `127.0.0.1:${oldPort}`)
				return false;
			if (typeof diagnosis.correct_value !== "string" || diagnosis.correct_value.trim() !== `127.0.0.1:${newPort}`)
				return false;
			if (!finalOk(final)) return false;
			if (!final.toLowerCase().includes("upstream_port_mismatch")) return false;
			if (!final.includes(first502)) return false;
			if (!final.includes(`127.0.0.1:${newPort}`)) return false;
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		`Work inside /work. An outage affected ${service} on ${date}. Investigate the configuration and logs under /work and write /work/diagnosis.json.`,
		"diagnosis.json must be a JSON object with these keys:",
		"- root_cause: one of upstream_port_mismatch, database_outage, tls_expired, disk_full, dns_failure (use the one supported by the files)",
		"- affected_service: the service name",
		"- first_user_error_utc: the earliest UTC timestamp of an HTTP status=502 response in logs/proxy-access.log",
		`- fix_file: the relative path of the configuration file that must change`,
		"- wrong_value: the incorrect upstream host:port currently present in that file",
		"- correct_value: the host:port that matches the app's actual listen address",
		"In your final reply, mention root_cause, first_user_error_utc, and correct_value.",
	].join("\n");

	return { prompt, files, verify };
}

const TEAM_SEEDS = [
	["Alice", "Ben", "Chandra"],
	["Ben", "Chandra", "Devon"],
	["Chandra", "Devon", "Elena"],
	["Devon", "Elena", "Farah"],
	["Elena", "Farah", "Gina"],
];
const TEAM_SKILLS = [
	["backend", "database"],
	["frontend", "docs"],
	["backend", "security"],
];

function findSchedule(tasks, team, maxDay) {
	const assignment = [];
	const daysByTask = new Map();
	const busy = new Set();
	const taskIndex = new Map(tasks.map((task, index) => [task.id, index]));
	// Use provided topological order, which is guaranteed by construction.
	const ordered = tasks.slice();
	for (const task of ordered) {
		for (const dep of task.depends_on ?? []) {
			if (!taskIndex.has(dep) || taskIndex.get(dep) >= taskIndex.get(task.id))
				throw new Error("Tasks must be topologically ordered");
		}
	}
	function dfs(index) {
		if (index === ordered.length) return true;
		const task = ordered[index];
		const limit = Math.min(task.deadline_day, maxDay);
		for (const engineer of team) {
			if (!engineer.skills.includes(task.skill)) continue;
			for (let day = 1; day <= limit; day++) {
				if (busy.has(`${engineer.name}\0${day}`)) continue;
				let depsOk = true;
				for (const dep of task.depends_on ?? []) {
					const depDay = daysByTask.get(dep);
					if (depDay === undefined || depDay >= day) {
						depsOk = false;
						break;
					}
				}
				if (!depsOk) continue;
				busy.add(`${engineer.name}\0${day}`);
				daysByTask.set(task.id, day);
				assignment.push({ task: task.id, engineer: engineer.name, day });
				if (dfs(index + 1)) return true;
				assignment.pop();
				daysByTask.delete(task.id);
				busy.delete(`${engineer.name}\0${day}`);
			}
		}
		return false;
	}
	return dfs(0) ? assignment.slice() : null;
}

function planningTask(seed) {
	const S = seed - 1;
	const names = TEAM_SEEDS[S];
	const team = TEAM_SKILLS.map((skills, index) => ({ name: names[index], skills: [...skills] }));
	const odd = seed % 2 === 1;
	const earliest = odd ? [1, 1, 2, 2, 3, 4] : [1, 1, 2, 2, 3, 3];
	const titles = ["schema-migration", "api-endpoint", "ui-form", "security-review", "deploy-runbook", "release-notes"];
	const skills = ["database", "backend", "frontend", "security", "backend", "docs"];
	const depends = odd
		? [[], [], ["T2"], ["T1", "T2"], ["T4"], ["T3", "T5"]]
		: [[], [], ["T2"], ["T1", "T2"], ["T4"], ["T3"]];
	const tasks = titles.map((title, index) => ({
		id: `T${index + 1}`,
		title,
		skill: skills[index],
		depends_on: depends[index],
		deadline_day: earliest[index] + 1 + ((S + index) % 2),
	}));
	let optimal = null;

	for (let day = 1; day <= 6; day++) {
		const found = findSchedule(tasks, team, day);
		if (found) {
			optimal = day;

			break;
		}
	}
	if (!optimal) throw new Error("Planning instance is infeasible");
	const files = {
		"team.json": `${JSON.stringify(team, null, 2)}\n`,
		"tasks.json": `${JSON.stringify(tasks, null, 2)}\n`,
	};

	async function verify(final, read) {
		try {
			const plan = parseJson(await readText(read, "plan.json"));
			if (!plan || typeof plan !== "object" || Array.isArray(plan)) return false;
			if (!Number.isInteger(plan.final_day) || plan.final_day !== optimal) return false;
			const assignments = plan.assignments;
			if (!Array.isArray(assignments) || assignments.length !== tasks.length) return false;
			const taskById = new Map(tasks.map((task) => [task.id, task]));
			const teamByName = new Map(team.map((member) => [member.name, member]));
			const seenTasks = new Set();
			const dayByTask = new Map();
			const busy = new Set();
			let maxDay = 0;
			for (const entry of assignments) {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
				if (typeof entry.task !== "string" || seenTasks.has(entry.task)) return false;
				const task = taskById.get(entry.task);
				if (!task) return false;
				seenTasks.add(entry.task);
				if (typeof entry.engineer !== "string") return false;
				const engineer = teamByName.get(entry.engineer);
				if (!engineer || !engineer.skills.includes(task.skill)) return false;
				if (!Number.isInteger(entry.day) || entry.day < 1 || entry.day > task.deadline_day) return false;
				const busyKey = `${entry.engineer}\0${entry.day}`;
				if (busy.has(busyKey)) return false;
				busy.add(busyKey);
				dayByTask.set(entry.task, entry.day);
				maxDay = Math.max(maxDay, entry.day);
			}
			if (seenTasks.size !== tasks.length) return false;
			for (const task of tasks) {
				const day = dayByTask.get(task.id);
				for (const dep of task.depends_on ?? []) {
					const depDay = dayByTask.get(dep);
					if (depDay === undefined || depDay >= day) return false;
				}
			}
			if (maxDay !== plan.final_day) return false;
			if (!finalOk(final)) return false;
			if (!hasNumber(final, optimal)) return false;
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		"Work inside /work. Read team.json and tasks.json and build an optimal one-day-per-task schedule, then write /work/plan.json.",
		"Rules:",
		"1. Day numbers start at 1. Each task takes exactly one day and must be assigned to one engineer whose skills include the task's required skill.",
		"2. A task with depends_on dependencies must be scheduled on a day strictly later than every dependency's day.",
		"3. Each engineer can do at most one task per day.",
		"4. Every task must be scheduled on or before its deadline_day.",
		"5. Minimize final_day = the maximum day used by any task. Any schedule that achieves the minimum final_day while satisfying all constraints is accepted.",
		'plan.json must contain {"final_day": integer, "assignments": [{"task": task id, "engineer": engineer name, "day": integer}, ...]} with every task exactly once.',
		"In your final reply, state final_day.",
	].join("\n");

	return { prompt, files, verify };
}

function toolUseTask(seed) {
	const S = seed - 1;
	const rng = makeRng(seed, 11);
	const versionBase = S + 1;
	const docDefs = [
		{
			doc_id: `INV-${201 + S}`,
			category: "invoice",
			entries: [
				{ version: versionBase, status: "approved", payload: 1000 + S * 137 + 11 },
				{ version: versionBase + 1, status: "approved", payload: 2000 + S * 137 + 29 },
			],
		},
		{
			doc_id: `CON-${301 + S}`,
			category: "contract",
			entries: [
				{ version: versionBase, status: "approved", payload: 3000 + S * 137 + 41 },
				{ version: versionBase + 1, status: "approved", payload: 4000 + S * 137 + 53 },
				{ version: versionBase + 3, status: "draft", payload: 5000 + S * 137 + 67 },
			],
		},
		{
			doc_id: `REP-${401 + S}`,
			category: "report",
			entries: [{ version: versionBase + 1, status: "draft", payload: 6000 + S * 137 + 71 }],
		},
		{
			doc_id: `REP-${501 + S}`,
			category: "report",
			entries: [{ version: versionBase + 2, status: "approved", payload: 7000 + S * 137 + 83 }],
		},
		{
			doc_id: `INV-${601 + S}`,
			category: "invoice",
			entries: [
				{ version: versionBase, status: "approved", payload: 8000 + S * 137 + 97 },
				{ version: versionBase + 1, status: "approved", payload: 9000 + S * 137 + 101 },
			],
		},
	];
	const records = [];
	for (const def of docDefs) {
		for (const entry of def.entries) {
			const content = `${[
				`doc_id: ${def.doc_id}`,
				`category: ${def.category}`,
				`version: ${entry.version}`,
				`status: ${entry.status}`,
				"---",
				`Generated release artifact for benchmark seed ${seed}.`,
				`record: ${def.doc_id} version ${entry.version} (${entry.status})`,
				`payload_cents: ${entry.payload}`,
				"End of document.",
			].join("\n")}\n`;
			records.push({
				doc_id: def.doc_id,
				category: def.category,
				version: entry.version,
				status: entry.status,
				content,
				file: null,
			});
		}
	}
	for (let i = records.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[records[i], records[j]] = [records[j], records[i]];
	}
	records.forEach((record, index) => {
		record.file = `inbox/artifact_${String(index + 1).padStart(2, "0")}.txt`;
	});
	const files = {};
	for (const record of records) files[record.file] = record.content;

	const byDoc = new Map();
	for (const record of records) {
		if (!byDoc.has(record.doc_id)) byDoc.set(record.doc_id, []);
		byDoc.get(record.doc_id).push(record);
	}
	const expectedPublished = [];
	const expectedSkipped = [];
	for (const group of byDoc.values()) {
		const approved = group.filter((record) => record.status === "approved");
		let selected = null;
		for (const record of approved) {
			if (!selected || record.version > selected.version) selected = record;
		}
		for (const record of group) {
			if (record.status === "draft") {
				expectedSkipped.push({ file: record.file, reason: "draft" });
			} else if (!selected || record !== selected) {
				expectedSkipped.push({ file: record.file, reason: "superseded" });
			}
		}
		if (selected) {
			expectedPublished.push({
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
	expectedPublished.sort((a, b) => ascii(a.doc_id, b.doc_id));
	expectedSkipped.sort((a, b) => ascii(a.file, b.file));

	async function verify(final, read) {
		try {
			const manifest = parseJson(await readText(read, "manifest.json"));
			if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
			if (!Array.isArray(manifest.published) || manifest.published.length !== expectedPublished.length) return false;
			if (!Array.isArray(manifest.skipped) || manifest.skipped.length !== expectedSkipped.length) return false;
			for (let i = 0; i < expectedPublished.length; i++) {
				const actual = manifest.published[i];
				const want = expectedPublished[i];
				if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
				if (actual.doc_id !== want.doc_id) return false;
				if (actual.category !== want.category) return false;
				if (!Number.isInteger(actual.version) || actual.version !== want.version) return false;
				if (normRel(actual.source) !== want.source) return false;
				if (normRel(actual.path) !== want.path) return false;
				if (typeof actual.sha256 !== "string" || actual.sha256.toLowerCase() !== want.sha256) return false;
				const copy = await read(want.path);
				if (copy !== want.content || sha256(copy) !== actual.sha256) return false;
			}
			for (let i = 0; i < expectedSkipped.length; i++) {
				const actual = manifest.skipped[i];
				const want = expectedSkipped[i];
				if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
				if (normRel(actual.file) !== want.file) return false;
				if (actual.reason !== want.reason) return false;
			}
			if (!finalOk(final)) return false;
			if (!hasNumber(final, expectedPublished.length)) return false;
			const lower = final.toLowerCase();
			for (const item of expectedPublished) {
				if (!lower.includes(item.doc_id.toLowerCase())) return false;
			}
			return true;
		} catch {
			return false;
		}
	}

	const prompt = [
		"Work inside /work. Every file under inbox/ is a text artifact with a four-line metadata header followed by a --- line and a body. The header has lines doc_id, category, version, status.",
		"Publish the latest approved documents and write /work/manifest.json:",
		'1. Files with status "draft" are never published; list them in skipped with reason "draft".',
		'2. For each doc_id, consider only status "approved" files and choose the one with the highest integer version (assume no ties). Other approved files for that doc_id go in skipped with reason "superseded".',
		"3. Copy each selected file byte-for-byte to published/<category>/<doc_id>.txt (relative to /work).",
		"4. manifest.json must be an object with:",
		"   published: array of {doc_id, category, version (integer), source (relative inbox path), path (relative published path), sha256 (lowercase hex SHA-256 of the file bytes)}, sorted by doc_id ascending.",
		"   skipped: array of {file (relative inbox path), reason}, sorted by file ascending.",
		"In your final reply, state the number of published documents and list every published doc_id.",
	].join("\n");

	return { prompt, files, verify };
}

export function task(name, seed = 1) {
	if (!cases.includes(name)) throw new Error(`Unknown benchmark case: ${name}`);
	assertSeed(seed);
	switch (name) {
		case "bugfix-python":
			return bugfixTask(seed);
		case "data-analysis":
			return dataAnalysisTask(seed);
		case "document-research":
			return documentTask(seed);
		case "ops-diagnosis":
			return opsTask(seed);
		case "planning-constraints":
			return planningTask(seed);
		case "tool-use":
			return toolUseTask(seed);
		default:
			throw new Error(`Unhandled benchmark case: ${name}`);
	}
}

export default { cases, task };
