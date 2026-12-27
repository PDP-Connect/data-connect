// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Walks one journey on its own fresh app and writes down the answer. Run it through `verify-journeys.mjs`, which reads
 * the answer; this file's own exit code is only "did it work or not" and cannot say "could not tell".
 *
 * The app needs `--registry` (the local stand-in for the data source registry, see connect-source.spec.ts).
 */
import { test } from "@playwright/test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ANSWER_MS, answerOf, DESKTOP, type Journey, newRun, newWord, Person, type World } from "./journeys/person.ts"
import type { Scene, SceneStep } from "./scenes/scene-types.ts"
import { type Seeded, seedScene, signIn } from "./scenes/seed.ts"
import type { Stack } from "./scenes/stack.ts"

const WORLD = process.env.E2E_WORLD_DIR
const here = dirname(fileURLToPath(import.meta.url))

const journeys: Journey[] = []
for (const file of (await readdir(join(here, "journeys"))).filter(name => name.endsWith(".journey.ts")).sort()) {
  const { default: found } = (await import(`./journeys/${file}`)) as { default: Journey }
  if (`${found.id}.journey.ts` !== file) throw new Error(`${file} holds the journey "${found.id}"`)
  journeys.push(found)
}

function stackOf(): Stack {
  const dataDir = process.env.E2E_DATA_DIR!
  return {
    asUrl: process.env.E2E_AS_URL!,
    baseUrl: process.env.E2E_BASE_URL!,
    clockFile: join(dataDir, "journeys-do-not-move-the-clock"),
    codeRoot: dirname(here),
    dataDir,
    dbPath: join(dataDir, "e2e.sqlite"),
    localRevealProof: process.env.E2E_DESKTOP_PROOF,
    password: process.env.E2E_OWNER_PASSWORD!,
    rsUrl: process.env.E2E_RS_URL!,
    worldDir: WORLD!,
  }
}

const answers = async (url: string) => (await fetch(url, { redirect: "manual" }).catch(() => null)) !== null

for (const it of journeys) {
  test(`journey: ${it.id}`, async ({ browser }, info) => {
    test.setTimeout(5 * 60_000)
    const stack = stackOf()
    const context = await browser.newContext({
      viewport: it.size ?? DESKTOP,
      ...(it.timeZone ? { timezoneId: it.timeZone } : {}),
    })
    const page = await context.newPage()
    const me = new Person(page, stack.baseUrl, join(info.project.outputDir, "seen", it.id), async () =>
      (await answers(`${stack.baseUrl}/owner/login`)) && (await answers(`${stack.asUrl}/owner/login`))
    )
    let error: unknown
    try {
      const run = newRun()
      const word: World["word"] = name => newWord(name, run)
      const seed = (steps: readonly SceneStep[]): Promise<Seeded> =>
        seedScene({ id: `journey-${it.id}`, journey: "check", pages: [], steps, title: it.title } as unknown as Scene, stack, context)
      {
        await signIn(context, stack)
        const page = await context.newPage()
        await page.goto(`${stack.baseUrl}/`, { waitUntil: "networkidle" })
        const skip = page.getByRole("button", { exact: true, name: "Skip setup" })
        if (await skip.isVisible()) await skip.click()
        await page.waitForLoadState("networkidle")
        await page.close()
      }
      const seeded = await seed(it.prepare?.(word) ?? [])
      let queued = 500
      // From here on nothing waits longer than a person would.
      context.setDefaultTimeout(ANSWER_MS)
      await it.walk(me, {
        add: seed,
        asUrl: stack.asUrl,
        baseUrl: stack.baseUrl,
        dataDir: stack.dataDir,
        nextSync: async (connector, script) => {
          const queue = join(stack.dataDir, "scene-queue", connector)
          await mkdir(queue, { recursive: true })
          await writeFile(join(queue, `${String(++queued).padStart(4, "0")}.json`), JSON.stringify(script))
        },
        password: stack.password,
        rsUrl: stack.rsUrl,
        seeded,
        word,
        worldDir: stack.worldDir,
      })
    } catch (cause) {
      error = cause
    }
    const answer = answerOf(it.id, me, error)
    await mkdir(info.project.outputDir, { recursive: true })
    await writeFile(join(info.project.outputDir, `${it.id}.answer.json`), `${JSON.stringify(answer, null, 2)}\n`)
    // What the server itself knows of the last syncs: a page may only say that it could not tell why one stopped.
    if (answer.verdict !== "works") {
      const runs = await context.request.get(`${stack.asUrl}/_ref/runs?limit=5`).then(response => response.text()).catch(String)
      await writeFile(join(info.project.outputDir, `${it.id}.syncs.json`), runs)
    }
    await context.close()
    if (answer.verdict !== "works") throw new Error(`${answer.verdict}: ${answer.why}`)
  })
}
