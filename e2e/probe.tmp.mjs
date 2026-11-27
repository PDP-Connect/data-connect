import { chromium } from "playwright"
import { readFileSync } from "node:fs"
const base = process.argv[2], pw = readFileSync(process.argv[3], "utf8").trim()
const b = await chromium.launch({ executablePath: process.env.CH })
const ctx = await b.newContext(); const page = await ctx.newPage()
await page.goto(`${base}/owner/login?return_to=%2F`)
await page.locator("input[type=password]").fill(pw)
await Promise.all([page.waitForURL(u => !u.pathname.startsWith("/owner/login")), page.keyboard.press("Enter")])
const as = process.env.AS
const r = await ctx.request.get(as + "/v1/owner/connector-templates")
const j = await r.json().catch(()=>null)
console.log(r.status(), JSON.stringify((j?.data ?? j?.templates ?? j)?.filter?.(t => /amazon|venmo|chase|github_browser/.test(JSON.stringify(t.connector_key ?? t.connector_id ?? ""))).map(t => [t.connector_key ?? t.connector_id, t.connector_readiness]) ?? Object.keys(j ?? {})))
for (const p of []) {
  await page.goto(base + p, { waitUntil: "networkidle" })
  if(p==="/sources/add") console.log(JSON.stringify(await page.$$eval("main a[href^='/sources/add/']",as=>as.map(a=>[a.textContent.trim().slice(0,40),a.getAttribute("href")]))));
  console.log("==", p, "\n" + (await page.innerText("main")).slice(0, 500))
}
await b.close()
