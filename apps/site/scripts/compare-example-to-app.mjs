// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Is the approval example on the site drawn the way the app's own approval page is drawn?
//
// It starts the practice scene "approval-picker-one-unchecked" (an app asking to read from one data source, nothing ticked), builds the
// site's static export, opens the app's real approval page and the example in the same state, and compares the computed style of the same
// elements one by one: 390 px wide, with a mouse and as a touch device, light and dark. It prints how many values it compared and each one
// that differs (element, property, both values), and exits 1 when any differs, when an element is missing on either page, or when the two
// pages are not in the same state. MAKING.md ("The approval example is the app's page") says how to run it and read it.
//
//   node scripts/compare-example-to-app.mjs                       build the export, start the scene, compare, stop everything
//   node scripts/compare-example-to-app.mjs --export <dir>        compare against an export already built (skips the build)
//   node scripts/compare-example-to-app.mjs --out <file.json>     also write every value read from both pages
//
// The same state on both pages: the example opens with its first type ticked, so the first type of the first source is ticked on the app's
// page too (the source's box then shows the dash on both), and the confirm box is left unticked on both. Elements whose text differs
// (the practice person's own wording against the scene's) skip width and height; nothing else is skipped.
//
// Needs: the console and the workspace packages built (`pnpm --dir e2e run -s scenes doctor --build`), a Chromium (SCENE_CHROMIUM, else
// Playwright's own), and the scene ports 18700-18749 free. One scene and one build at a time: never run it beside another scene or build.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SITE = path.join(ROOT, "apps", "site");
const SCENE = "approval-picker-one-unchecked";
const SIZE = { width: 390, height: 844 };

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const exportDir = flag("--export") ? path.resolve(flag("--export")) : path.join(SITE, "out");
const outFile = flag("--out") ? path.resolve(flag("--out")) : undefined;

// ---- what is read from a page (runs inside the page; the same on both) ----

const PROBES = () => {
  const PROPS = ["width", "height", "appearance", "accent-color", "color-scheme", "background-color", "border-top-width", "border-top-style", "border-top-color", "border-right-width", "border-right-style", "border-right-color", "border-bottom-width", "border-bottom-style", "border-bottom-color", "border-left-width", "border-left-style", "border-left-color", "border-radius", "color", "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left", "display", "position", "box-shadow", "outline-style", "outline-width", "opacity", "min-height", "min-width", "text-decoration-line", "text-decoration-color", "text-underline-offset", "cursor", "flex-shrink", "gap"];
  const cs = (el) => { const s = getComputedStyle(el); const o = {}; for (const p of PROPS) o[p] = s.getPropertyValue(p); return o; };
  const q = (s, r = document) => r.querySelector(s);
  const byText = (sel, t) => [...document.querySelectorAll(sel)].find((e) => e.textContent.trim() === t);
  const out = {};
  const add = (key, el) => {
    if (!el) { out[key] = null; return; }
    out[key] = { text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 50), props: cs(el) };
    // What a tick box shows (ticked, or the dash) and whether a link is one: the two pages must be in the same state before styles are read.
    if (el instanceof HTMLInputElement && el.type === "checkbox") out[key].state = { checked: el.checked, indeterminate: el.indeterminate };
    if (el instanceof HTMLAnchorElement) out[key].state = { isLink: el.hasAttribute("href") };
  };
  add("html", document.documentElement); add("body", document.body);
  out["html"].attrs = { class: document.documentElement.className.replace(/__variable_\w+/g, "font-var").trim(), dataTheme: document.documentElement.dataset.theme, style: document.documentElement.getAttribute("style"), dataDensity: document.documentElement.dataset.density };
  add("header", q('[class*="railFooter"]'));
  add("h1", q("h1"));
  for (const t of ["Who is asking", "For how long", "After you allow", "What it can read"]) add("h2:" + t, byText("h2", t));
  add("cb:source", q('[class*="sourceLabel"] input[type=checkbox]'));
  add("cb:type1", q('[class*="streamRow"] input[type=checkbox]'));
  const rows = [...document.querySelectorAll('[class*="streamRow"]')];
  add("cb:type2", rows[1] && rows[1].querySelector("input[type=checkbox]"));
  add("cb:confirm", q('[class*="confirmTick"] input[type=checkbox]'));
  add("label:source", q('[class*="sourceLabel"]'));
  add("label:confirm", q('[class*="confirmTick"]'));
  const confirm = q('[class*="confirmTick"]');
  add("line:aboveConfirm", confirm && confirm.previousElementSibling);
  add("row:sourceHead", q('[class*="sourceHead"]'));
  add("row:type1", rows[0]);
  if (rows[0]) { const kids = [...rows[0].querySelectorAll("*")].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())); kids.slice(0, 4).forEach((e, i) => add("type1:text" + i, e)); }
  add("btn:More", [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "More"));
  add("btn:expand", q('[class*="expandB"]'));
  add("btn:Allow", byText("button", "Allow"));
  add("btn:Don’t allow", byText("button", "Don’t allow"));
  add("btn:Select all", byText("button", "Select all"));
  add("btn:Clear", byText("button", "Clear"));
  for (const t of ["24 hours", "90 days", "1 year", "Until I remove it", "Pick a date"]) add("chip:" + t, byText("button", t));
  add("btn:What happens", byText("button", "What happens to data it has read"));
  add("link:Technical details", [...document.querySelectorAll("a, button")].find((e) => e.textContent.trim() === "Technical details"));
  let bar = confirm; while (bar && !bar.contains(byText("button", "Allow"))) bar = bar.parentElement;
  add("bar", bar);
  add("foot", q("footer"));
  return out;
};

// ---- the scene and the export ----

function startScene() {
  const env = { ...process.env, TEST_TMPDIR: process.env.TEST_TMPDIR || path.join(os.homedir(), ".tmp", "dc-scenes-compare") };
  fs.mkdirSync(env.TEST_TMPDIR, { recursive: true });
  const child = spawn("pnpm", ["--dir", "e2e", "run", "-s", "scenes", "serve", SCENE], { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  let log = "";
  child.stderr.on("data", (d) => { log += d; });
  const ready = new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`the scene did not start in 5 minutes:\n${log}${text}`)), 300000);
    child.stdout.on("data", (d) => {
      text += d;
      const from = text.indexOf("{"), to = text.lastIndexOf("}");
      if (from < 0 || to < from || !text.includes('"stop"')) return;
      clearTimeout(timer);
      try { ok(JSON.parse(text.slice(from, to + 1))); } catch (e) { fail(e); }
    });
    child.on("exit", (code) => { clearTimeout(timer); fail(new Error(`the scene stopped (exit ${code}) before it was ready:\n${log}${text}`)); });
  });
  const stop = () => new Promise((done) => {
    if (child.exitCode !== null) return done();
    child.on("exit", () => done());
    try { process.kill(-child.pid, "SIGINT"); } catch { done(); }
    setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } done(); }, 30000).unref();
  });
  return { ready, stop };
}

function buildExport() {
  const run = spawnSync("pnpm", ["--dir", "apps/site", "run", "build"], { cwd: ROOT, env: { ...process.env, SITE_PINNED_CATALOG: "1" }, stdio: ["ignore", "inherit", "inherit"] });
  if (run.status !== 0) throw new Error(`the site's build failed (exit ${run.status})`);
}

/** Serves the export as the site's host does, plus /wrap: the example alone in a bare frame, as the main page shows it (the example leaves a page that is not framed). */
function serveExport(dir) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".txt": "text/plain", ".ico": "image/x-icon" };
  const wrap = `<!doctype html><html><head><script>(function(){var t=location.search.match(/theme=(light|dark)/);document.documentElement.dataset.theme=t?t[1]:"light"})()</script><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><iframe src="/approval-example" style="border:0;display:block;width:100vw;height:100vh"></iframe></body></html>`;
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/wrap") { res.setHeader("content-type", "text/html"); res.end(wrap); return; }
    if (p.endsWith("/")) p += "index.html";
    let f = path.join(dir, p);
    // A page is its .html file (the export also has a folder of the same name that holds the page's data).
    if (fs.existsSync(`${f}.html`)) f += ".html";
    if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; res.end("no"); return; }
    res.setHeader("content-type", types[path.extname(f)] ?? "application/octet-stream");
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// ---- the app's page ----

/** The app's real approval page for an app that asks to read: signed in as the scene's owner, as a person opens it from the app's own link. */
async function appPage(context, scene) {
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await (await context.request.post(`${scene.baseUrl}/oauth/register`, { data: { client_name: "Scene Assistant", grant_types: ["authorization_code"], redirect_uris: [redirect], token_endpoint_auth_method: "none" } })).json();
  const query = new URLSearchParams({ client_id: String(reg.client_id), code_challenge: crypto.createHash("sha256").update("scene-picker-verifier".repeat(3)).digest("base64url"), code_challenge_method: "S256", redirect_uri: redirect, response_type: "code", scope: "mcp" });
  const page = await context.newPage();
  await page.goto(`${scene.baseUrl}/owner/login?return_to=%2F`);
  if (new URL(page.url()).pathname.startsWith("/owner/login")) {
    await page.locator("input[type=password]").fill(fs.readFileSync(scene.ownerPasswordFile, "utf8").trim());
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/owner/login")), page.keyboard.press("Enter")]);
  }
  await page.goto(`${scene.baseUrl}/oauth/authorize?${query}`, { waitUntil: "load" });
  return page;
}

// ---- compare ----

async function readBoth(browser, scene, site) {
  const res = {};
  for (const pointer of ["mouse", "touch"]) for (const scheme of ["light", "dark"]) {
    const opts = { viewport: SIZE, deviceScaleFactor: 1, colorScheme: scheme, ...(pointer === "touch" ? { hasTouch: true, isMobile: true } : {}) };
    const ctx = await browser.newContext(opts);
    const app = await appPage(ctx, scene);
    await app.waitForSelector('[class*="expandB"]');
    await app.waitForTimeout(800);
    const expand = app.locator('[class*="expandB"]').first();
    if ((await expand.getAttribute("aria-label")).startsWith("Show")) await expand.click();
    // The example opens with its first type ticked: tick the first type of the first source here. The confirm box stays unticked.
    await app.locator('[class*="streamRow"] input[type=checkbox]').first().check();
    await app.mouse.move(1, 1); await app.evaluate(() => document.activeElement && document.activeElement.blur());
    await app.waitForTimeout(500);
    const A = await app.evaluate(PROBES);
    const ctx2 = await browser.newContext(opts);
    const ex = await ctx2.newPage();
    await ex.goto(`${site}/wrap?theme=${scheme}`);
    await ex.waitForTimeout(3000);
    const frame = ex.frames().find((f) => f.url().includes("approval-example"));
    if (!frame) throw new Error("the example did not open in its frame");
    const E = await frame.evaluate(PROBES);
    res[`${pointer}-${scheme}`] = { app: A, example: E, mediaCoarse: await app.evaluate(() => matchMedia("(pointer: coarse)").matches) };
    await ctx.close(); await ctx2.close();
  }
  return res;
}

function diff(res) {
  let compared = 0;
  const diffs = [];
  for (const [mode, { app, example }] of Object.entries(res)) {
    for (const key of Object.keys({ ...app, ...example })) {
      const a = app[key], e = example[key];
      if (!a || !e) { diffs.push(`${mode} ${key}: ${a ? "only in the app" : e ? "only in the example" : "in neither"}`); continue; }
      const sameText = a.text === e.text;
      for (const p of Object.keys(a.props)) {
        if (!sameText && (p === "width" || p === "height")) continue;
        compared++;
        if (a.props[p] !== e.props[p]) diffs.push(`${mode} ${key} [${a.text}|${e.text}] ${p}: app=${a.props[p]} example=${e.props[p]}`);
      }
      for (const k of Object.keys({ ...(a.state ?? {}), ...(e.state ?? {}) })) { compared++; if (a.state?.[k] !== e.state?.[k]) diffs.push(`${mode} ${key} state ${k}: app=${a.state?.[k]} example=${e.state?.[k]}`); }
      if (key === "html") for (const k of Object.keys({ ...a.attrs, ...e.attrs })) { compared++; if (a.attrs[k] !== e.attrs[k]) diffs.push(`${mode} html attribute ${k}: app=${a.attrs[k]} example=${e.attrs[k]}`); }
    }
  }
  return { compared, diffs };
}

// The two pages must start in the state this comparison means: the first type ticked (so the source shows the dash) and the confirm box not ticked.
function stateProblems(res) {
  const problems = [];
  for (const [mode, { app, example }] of Object.entries(res)) for (const [name, page] of [["app", app], ["example", example]]) {
    if (page["cb:type1"]?.state?.checked !== true) problems.push(`${mode} ${name}: the first type is not ticked`);
    if (page["cb:source"]?.state?.indeterminate !== true) problems.push(`${mode} ${name}: the source's box does not show the dash`);
    if (page["cb:confirm"]?.state?.checked !== false) problems.push(`${mode} ${name}: the confirm box is not unticked`);
  }
  return problems;
}

async function main() {
  if (!args.includes("--export")) buildExport();
  if (!fs.existsSync(path.join(exportDir, "approval-example.html"))) throw new Error(`${exportDir} has no approval-example.html: not an export of the site`);
  const pw = await import("playwright");
  const scene = startScene();
  let server, browser;
  try {
    const info = await scene.ready;
    server = await serveExport(exportDir);
    const site = `http://127.0.0.1:${server.address().port}`;
    browser = await pw.chromium.launch(process.env.SCENE_CHROMIUM ? { executablePath: process.env.SCENE_CHROMIUM } : {});
    const res = await readBoth(browser, info, site);
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(res, null, 1));
    const { compared, diffs } = diff(res);
    const problems = stateProblems(res);
    console.log(`compared ${compared} values (390 wide; mouse and touch; light and dark); differences ${diffs.length}; pages not in the same state ${problems.length}`);
    const lines = [...problems, ...diffs];
    for (const line of lines.slice(0, 100)) console.log(line);
    if (lines.length > 100) console.log(`... and ${lines.length - 100} more (--out writes everything read from both pages)`);
    process.exitCode = diffs.length + problems.length > 0 ? 1 : 0;
  } finally {
    if (browser) await browser.close();
    if (server) server.close();
    await scene.stop();
  }
}

main().catch((error) => { console.error(error.stack ?? String(error)); process.exit(2); });
