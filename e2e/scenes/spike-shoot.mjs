// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stage A spike: sign in as the owner on a running console, mint an owner
 * token through the real device flow, seed one scene, then photograph its pages
 * at 390x844 in light and dark and save each page's visible text.
 * Env: SCENE_BASE_URL, SCENE_OWNER_PASSWORD_FILE, SCENE_OUT, PDPP_AS_URL,
 * PDPP_RS_URL, PDPP_DB_PATH; optional SCENE_CHROMIUM (browser executable).
 * Usage: node e2e/scenes/spike-shoot.mjs <scene.json>
 */

import { spawn } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"

const here = dirname(fileURLToPath(import.meta.url))
const sceneFile = resolve(process.argv[2] ?? "")
const scene = JSON.parse(await readFile(sceneFile, "utf8"))
const base = process.env.SCENE_BASE_URL
const out = process.env.SCENE_OUT
const password = (await readFile(process.env.SCENE_OWNER_PASSWORD_FILE ?? "", "utf8")).trim()
await mkdir(out, { recursive: true })

const browser = await chromium.launch({ executablePath: process.env.SCENE_CHROMIUM || undefined })
const owner = await browser.newContext({ viewport: { width: 390, height: 844 } })
const page = await owner.newPage()
await page.goto(`${base}/owner/login?return_to=%2F`)
await page.locator("input[type=password]").fill(password)
await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/owner/login")), page.keyboard.press("Enter")])

const device = await (await page.request.post(`${base}/oauth/device_authorization`, { form: { client_id: "dataconnect-console" } })).json()
await page.goto(`${base}/device?user_code=${encodeURIComponent(device.user_code)}`)
await page.getByRole("button", { name: "Approve", exact: true }).click()
await page.getByText("Your device can finish signing in.").waitFor()
const token = await page.request.post(`${base}/oauth/token`, {
  form: { client_id: "dataconnect-console", device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
})
const { access_token: ownerToken } = await token.json()

const seedStarted = Date.now()
const seed = spawn(process.execPath, ["--import", "tsx", join(here, "seed-scene.mjs"), sceneFile], {
  cwd: dirname(dirname(here)),
  env: { PATH: process.env.PATH, HOME: process.env.HOME, PDPP_AS_URL: process.env.PDPP_AS_URL, PDPP_RS_URL: process.env.PDPP_RS_URL, PDPP_DB_PATH: process.env.PDPP_DB_PATH, PDPP_OWNER_TOKEN: ownerToken, PDPP_RUNTIME_QUIET: "1" },
  stdio: ["ignore", "pipe", "inherit"],
})
let seedOut = ""
seed.stdout.setEncoding("utf8").on("data", chunk => { seedOut += chunk })
if ((await new Promise(done => seed.once("close", done))) !== 0) throw new Error("seed failed")
const seeded = JSON.parse(seedOut.trim().split("\n").at(-1))
console.log(`seed ${((Date.now() - seedStarted) / 1000).toFixed(1)}s ${JSON.stringify(seeded)}`)

const index = []
for (const scheme of ["light", "dark"]) {
  await page.emulateMedia({ colorScheme: scheme })
  for (const template of scene.pages) {
    const path = template.replace("{connectionId}", encodeURIComponent(seeded.connectionId)).replace("{runId}", encodeURIComponent(seeded.runId ?? ""))
    const errors = []
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
    const started = Date.now()
    const response = await page.goto(`${base}${path}`, { waitUntil: "networkidle" })
    const name = `${scene.id}--${path.split("/")[1]}--phone-${scheme}`
    await page.screenshot({ path: join(out, `${name}.png`), fullPage: true })
    await writeFile(join(out, `${name}.txt`), await page.innerText("body"))
    index.push({ name, path, status: response?.status(), ms: Date.now() - started, consoleErrors: errors })
    page.removeAllListeners("console")
  }
}
await writeFile(join(out, `${scene.id}--index.json`), `${JSON.stringify({ seeded, shots: index }, null, 2)}\n`)
console.log(JSON.stringify(index))
await browser.close()
