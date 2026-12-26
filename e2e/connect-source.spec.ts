// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connect a source the way a person does: find it in the list, add it, paste a key, see records.
 * Then the registry goes away. Run with `pnpm run test:e2e connect-source.spec.ts --registry`.
 *
 * The registry is the scenes' stand-in (scenes/world/registry.ts). The product's install service runs;
 * the three calls to ghcr.io are answered locally, so the installer core's signature, digest and
 * provenance checks do NOT run here (scenes/DEPENDENCIES.md). The source's program is the scene
 * connector, which replays the run written below through the real connector protocol.
 */
import { expect, test, type Page } from "@playwright/test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loginAsOwner, BASE_URL } from "./capture-support.ts"

const WORLD = process.env.E2E_WORLD_DIR
test.skip(!WORLD, "needs the local registry: run with --registry")

const data = () => dirname(WORLD!)

async function scriptRun(name: string, repository: string): Promise<void> {
  const queue = join(data(), "scene-queue", "github")
  await mkdir(queue, { recursive: true })
  const record = {
    type: "RECORD",
    stream: "repositories",
    key: repository,
    data: { id: repository, name: repository, full_name: `e2e/${repository}` },
  }
  await writeFile(
    join(queue, `${name}.json`),
    JSON.stringify({ messages: [record, { type: "DONE", status: "succeeded", records_emitted: 1 }] })
  )
}

async function registry(catalogue: "ok" | "down"): Promise<void> {
  await mkdir(WORLD!, { recursive: true })
  await writeFile(join(WORLD!, "dials.json"), JSON.stringify({ catalogue }))
}

async function mainText(page: Page, path: string): Promise<string> {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "networkidle" })
  return (await page.locator("main").innerText()).replace(/\s+/g, " ")
}

test("find a source, add it, connect it and see its records; it stays usable without the registry", async ({
  page,
}) => {
  await scriptRun("001", "first-repository")
  await loginAsOwner(page)

  await page.goto(`${BASE_URL}/sources/add`, { waitUntil: "networkidle" })
  // GitHub is offered in two ways; this one asks for a token.
  await page.locator('main a[href="/data-sources/add/github"]').click()
  // Choosing it in the list is the yes: it is added without a second press.
  await page.getByLabel("GitHub personal access token").fill("e2e-not-a-real-token")
  await page.getByRole("button", { name: "Connect GitHub" }).click()
  await expect(page.getByRole("heading", { level: 1 })).toContainText("records were copied", { timeout: 60_000 })
  await page.getByRole("link", { name: "Open records" }).click()
  await expect(page.locator("main")).toContainText("first-repository")

  await page.goto(`${BASE_URL}/sources`, { waitUntil: "networkidle" })
  await page.locator('a[href^="/data-sources/cin_"]').filter({ hasText: "GitHub" }).click()
  await expect(page).toHaveURL(/\/data-sources\/cin_/)
  const sourcePath = new URL(page.url()).pathname

  // The registry goes away. The server still has the list it last checked.
  await registry("down")
  await page.waitForTimeout(1500)
  for (const path of ["/sources/add", "/data-sources/add/github", sourcePath]) {
    const text = await mainText(page, path)
    expect(text, path).not.toContain("can’t add GitHub")
    if (path !== "/sources/add") expect(text, path).toContain("GitHub")
  }

  // No kept list either, as on a computer that never read it: the page says so, and the source still works.
  // ("can’t add" is what an installed description that declares no way to connect says, list or no list.)
  await rm(join(data(), "connector-catalog-snapshot.json"))
  await page.waitForTimeout(1500)
  for (const path of ["/sources/add", "/data-sources/add/github", sourcePath]) {
    const text = await mainText(page, path)
    expect(text, path).not.toContain("can’t add GitHub")
    if (path !== "/sources/add") expect(text, path).toContain("GitHub")
  }
  const list = await mainText(page, "/sources/add")
  expect(list).toContain("DataConnect needs the internet to add a data source.")
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()

  await scriptRun("002", "second-repository")
  await page.goto(`${BASE_URL}${sourcePath}`, { waitUntil: "networkidle" })
  await page.getByRole("button", { name: "Sync now for GitHub" }).click()
  await expect(page.locator("main")).toContainText("second-repository", { timeout: 60_000 })

  // The registry comes back: Try again reads the list.
  await registry("ok")
  await page.goto(`${BASE_URL}/sources/add`, { waitUntil: "networkidle" })
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.locator("main")).not.toContainText("needs the internet", { timeout: 30_000 })
  await expect(page.locator("main")).toContainText("Amazon")
})
