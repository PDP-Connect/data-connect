// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Real-engine proof, not part of CI: loads a model in Chrome through the real
 * provider and harness, asks questions against the real MCP handler, and prints
 * what the model did. Weights come from a local https server so a 1 GB file is
 * not fetched from the internet each run.
 *
 *   node --import tsx apps/console/scripts/ask-engine-e2e/run.mts \
 *     --models <dir with <name>/<file>.gguf plus tokenizer files> \
 *     --model <name>/<file>.gguf --sha256 <hex> [--thinking on|off] [--headed] [--no-webgpu]
 *
 * Needs Chrome (CHROME_PATH or /usr/bin/google-chrome), openssl, and `vite` at the repository root.
 */
import { execFileSync } from "node:child_process";
import {
	createReadStream,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { createServer } from "node:https";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { chromium } from "playwright-core";
import { build } from "vite";

import { realServerTransport } from "../../src/lib/ask/harness/testing/real-server.ts";
import type { RunArgs, RunReport } from "./page.ts";

const { values: opts } = parseArgs({
	options: {
		headed: { type: "boolean" },
		model: { type: "string" },
		models: { type: "string" },
		"no-webgpu": { type: "boolean" },
		profile: { type: "string" },
		question: { multiple: true, type: "string" },
		sha256: { type: "string" },
		thinking: { type: "string" },
	},
});
if (!opts.models || !opts.model) {
	throw new Error("Pass --models <dir> and --model <folder>/<file>.gguf");
}

const here = fileURLToPath(new URL(".", import.meta.url));
const work = mkdtempSync(join(homedir(), ".tmp", "ask-engine-e2e-"));
mkdirSync(work, { recursive: true });
const cleanup: (() => void)[] = [
	() => rmSync(work, { force: true, recursive: true }),
];

// 1. The browser bundle, with its workers, built the way the app's bundler builds them.
await build({
	build: {
		emptyOutDir: true,
		lib: {
			entry: join(here, "page.ts"),
			fileName: () => "page.js",
			formats: ["es"],
		},
		minify: false,
		outDir: join(work, "dist"),
	},
	configFile: false,
	logLevel: "warn",
	root: resolve(here, "../.."),
	worker: { format: "es" },
});

// 2. A throwaway certificate: the app only accepts https model addresses.
execFileSync(
	"openssl",
	[
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-subj",
		"/CN=127.0.0.1",
		"-addext",
		"subjectAltName=IP:127.0.0.1",
		"-keyout",
		join(work, "key.pem"),
		"-out",
		join(work, "cert.pem"),
	],
	{ stdio: "ignore" },
);

// 3. The real MCP handler, over a record server that has two coffee-filter orders.
const rsFetch = (async (input: string | URL | Request) => {
	const url = new URL(input.toString());
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			headers: { "content-type": "application/json" },
			status,
		});
	if (url.pathname === "/v1/search") {
		return json({
			hits: [
				{
					connection_id: "cin_a",
					connector_key: "amazon",
					display_name: "Amazon",
					id: "o1",
					stream: "orders",
					title: "Melitta cone coffee filters #4, 100 ct",
				},
				{
					connection_id: "cin_a",
					connector_key: "amazon",
					display_name: "Amazon",
					id: "o2",
					stream: "orders",
					title: "Chemex bonded filters, 100 ct",
				},
			],
			object: "list",
		});
	}
	const record = url.pathname.match(/^\/v1\/streams\/orders\/records\/(o\d)$/);
	if (record) {
		const titles: Record<string, string> = {
			o1: "Melitta cone coffee filters #4, 100 ct",
			o2: "Chemex bonded filters, 100 ct",
		};
		return json({
			connection_id: "cin_a",
			connector_key: "amazon",
			data: {
				order_date: "2026-08-02",
				quantity: 1,
				title: titles[record[1] as string],
			},
			id: record[1],
			object: "record",
			stream: "orders",
		});
	}
	return json({ error: { code: "not_found", type: "not_found" } }, 404);
}) as typeof fetch;
const mcp = realServerTransport(rsFetch);

const types: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".json": "application/json",
};
const server = createServer(
	{
		cert: readFileSync(join(work, "cert.pem")),
		key: readFileSync(join(work, "key.pem")),
	},
	async (req, res) => {
		const url = new URL(req.url ?? "/", "https://x");
		const path = decodeURIComponent(url.pathname);
		res.setHeader("access-control-allow-origin", "*");
		if (path === "/mcp") {
			const body = await new Promise<string>((ok) => {
				let s = "";
				req.on("data", (d) => (s += d));
				req.on("end", () => ok(s));
			});
			const response = await mcp("/mcp", {
				body,
				headers: Object.fromEntries(
					Object.entries(req.headers).filter(
						(e): e is [string, string] => typeof e[1] === "string",
					),
				),
				method: "POST",
				signal: new AbortController().signal,
			});
			res.writeHead(response.status, Object.fromEntries(response.headers));
			res.end(Buffer.from(await response.arrayBuffer()));
			return;
		}
		const file =
			path === "/"
				? undefined
				: path.startsWith("/m/")
					? join(opts.models as string, path.slice(3))
					: join(work, "dist", path);
		if (path === "/") {
			res.setHeader("content-type", "text/html");
			res.end('<!doctype html><script type="module" src="/page.js"></script>');
			return;
		}
		let st: ReturnType<typeof statSync> | undefined;
		try {
			st = file ? statSync(file) : undefined;
		} catch {
			st = undefined;
		}
		if (!file || !st?.isFile() || path.includes("..")) {
			res.statusCode = 404;
			res.end();
			return;
		}
		res.setHeader("accept-ranges", "bytes");
		res.setHeader(
			"content-type",
			types[extname(file)] ?? "application/octet-stream",
		);
		res.setHeader("etag", `"${st.size}-${Math.floor(st.mtimeMs)}"`);
		const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
		const start = range ? Number(range[1]) : 0;
		const end = range?.[2] ? Number(range[2]) : st.size - 1;
		if (range) {
			res.statusCode = 206;
			res.setHeader("content-range", `bytes ${start}-${end}/${st.size}`);
		}
		res.setHeader("content-length", end - start + 1);
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(file, { end, start }).pipe(res);
	},
);
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
cleanup.push(() => server.close());
const port = (server.address() as { port: number }).port;

// 4. Chrome, with a fresh profile unless one is named (a named profile keeps the engine's disk cache).
const profile = opts.profile ?? join(work, "profile");
const gpuFlags = [
	"--enable-unsafe-webgpu",
	"--enable-features=Vulkan",
	...(opts.headed ? [] : ["--use-angle=vulkan", "--ignore-gpu-blocklist"]),
];
const context = await chromium.launchPersistentContext(profile, {
	args: [
		"--no-sandbox",
		"--ignore-certificate-errors",
		...(opts["no-webgpu"] ? [] : gpuFlags),
	],
	executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
	headless: !opts.headed,
});
cleanup.push(() => void context.close());
try {
	const page = await context.newPage();
	page.on("console", (m) => {
		if (m.type() === "error" || m.type() === "warning")
			console.error("[page]", m.text().slice(0, 300));
	});
	await page.goto(`https://127.0.0.1:${port}/`);
	const args: RunArgs = {
		maxQuestions: 2,
		modelUrl: `https://127.0.0.1:${port}/m/${opts.model}`,
		questions: opts.question?.length
			? opts.question
			: ["Which coffee filters did I buy?", "And how many of each?"],
		sha256: opts.sha256,
		thinking: opts.thinking === undefined ? undefined : opts.thinking === "on",
	};
	const report = (await page.evaluate(
		(a) =>
			(
				window as unknown as { runAsk: (a: RunArgs) => Promise<RunReport> }
			).runAsk(a),
		args,
	)) as RunReport;
	for (const [i, ex] of report.exchanges.entries()) {
		console.log(`\nQ${i + 1}: ${ex.question}`);
		for (const part of ex.parts) {
			if (part.type === "tool")
				console.log(
					`  call ${part.name} ${part.argumentsText}${part.isError ? "  [error]" : ""}`,
				);
			else console.log(`  answer: ${part.text}`);
		}
		console.log(
			`  status: ${ex.status}${ex.message ? ` (${ex.message})` : ""}`,
		);
	}
	console.log("\nmodel turns:");
	for (const [i, t] of report.turns.entries())
		console.log(
			`  turn ${i + 1}:`,
			JSON.stringify(t.usage),
			t.events.map((e) => e.slice(0, 160)).join(" | "),
		);
	console.log("engine stats per turn:", JSON.stringify(report.turnStats));
	console.log(
		"status trail:",
		report.statusTrail.join(" > "),
		`(download progress updates: ${report.downloadSamples})`,
	);
	console.log("backend:", report.backend);
	console.log("device:", JSON.stringify(report.device));
} finally {
	for (const fn of cleanup.reverse()) fn();
}
