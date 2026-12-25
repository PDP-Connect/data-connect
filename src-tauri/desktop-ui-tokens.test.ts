// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, readdirSync } from "node:fs"
import { JSDOM } from "jsdom"
import postcss, { type Root } from "postcss"
import { expect, test } from "vitest"
import {
  buildDesktopUiTokensCss,
  DESKTOP_UI_TOKENS_OUTPUT,
} from "../reference-implementation/scripts/generate-hosted-ui-tokens.ts"

const publicDir = new URL("../public/", import.meta.url)
const readAsset = (name: string) => readFileSync(new URL(name, publicDir), "utf8")
const generated = readFileSync(DESKTOP_UI_TOKENS_OUTPUT, "utf8")
const tokenNames = new Set([...generated.matchAll(/^\s*(--[\w-]+):/gm)].map(([, name]) => name))

test("the desktop tokens are generated from the current console tokens", () => {
  expect(
    generated,
    "Run pnpm --dir reference-implementation run refresh:hosted-ui-tokens"
  ).toBe(buildDesktopUiTokensCss())
})

const pages = readdirSync(publicDir).filter(name => name.endsWith(".html"))
const sharedStyles = "desktop-window.css"

test.each(pages)("%s loads the desktop tokens and follows the system theme", name => {
  const html = readAsset(name)
  expect(html).toMatch(/<html\b[^>]*\bdata-theme="system"/)
  expect(html).toContain('rel="stylesheet" href="desktop-ui-tokens.generated.css"')
  expect(html).toContain(`rel="stylesheet" href="${sharedStyles}"`)
})

test("the recovery window explains how to unlock your data", () => {
  const { window } = new JSDOM(readAsset("recovery.html"), {
    url: "http://localhost/recovery.html",
    runScripts: "dangerously",
  })
  try {
    const { document } = window
    const recovery = document.querySelector<HTMLElement>("#vault-recovery")
    expect(recovery?.hidden).toBe(false)
    expect(document.title).toBe("DataConnect — Unlock your data")
    expect(recovery?.querySelector("h1")?.textContent).toBe("Unlock your data")
    expect(recovery?.querySelector("p")?.textContent?.trim().replace(/\s+/g, " ")).toBe(
      "DataConnect could not find the key that unlocks your data on this computer. If you saved a recovery code from Settings, paste it here."
    )
    expect(recovery?.querySelector("button")?.textContent).toBe("Unlock")
  } finally {
    window.close()
  }
})

test("a failed unlock shows the reason DataConnect gives, with the log one press away", async () => {
  const { window } = new JSDOM(readAsset("recovery.html"), {
    url: "http://localhost/recovery.html",
    runScripts: "dangerously",
    beforeParse(page) {
      Object.assign(page, {
        __TAURI__: { core: { invoke: () => Promise.reject("DataConnect couldn’t start. Your code is not the reason.") } },
      })
    },
  })
  try {
    const { document } = window
    const log = document.querySelector<HTMLElement>("#show-log")
    expect(log?.hidden).toBe(true)
    document.querySelector<HTMLTextAreaElement>("#code-input")!.value = "AAAA"
    document.querySelector<HTMLButtonElement>("#submit-button")!.click()
    await expect.poll(() => document.querySelector("#error")?.textContent).toContain("not the reason")
    expect(log?.hidden).toBe(false)
    expect(log?.closest("[hidden]")).toBeNull()
  } finally {
    window.close()
  }
})

function ruleDeclarations(css: Root, selector: string) {
  const declarations = new Map<string, string>()
  css.walkRules(selector, rule => {
    rule.walkDecls(({ prop, value }) => { declarations.set(prop, value) })
  })
  return declarations
}

test("desktop buttons use the console button variants and disabled state", () => {
  const brand = postcss.parse(readFileSync(
    new URL("../reference-implementation/vendor/brand-react/src/components.css", import.meta.url),
    "utf8"
  ))
  const desktop = postcss.parse(readAsset(sharedStyles))
  const filled = ruleDeclarations(desktop, "button")
  const outline = ruleDeclarations(desktop, "button.secondary,\nbutton.quiet,\n#logs")
  const consoleFilled = ruleDeclarations(brand, ".pdpp-btn")
  const consoleOutline = ruleDeclarations(brand, ".pdpp-btn--ghost")

  for (const property of ["background", "color", "border-radius"]) {
    expect(filled.get(property), property).toBe(consoleFilled.get(property))
  }
  for (const property of ["background", "color", "border-color"]) {
    expect(outline.get(property), property).toBe(consoleOutline.get(property))
  }
  expect(ruleDeclarations(desktop, "button:disabled")).toEqual(
    ruleDeclarations(brand, ".pdpp-btn:disabled")
  )
})

const styles = [
  [sharedStyles, readAsset(sharedStyles)],
  ...pages.map(name => {
    const blocks = readAsset(name).matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>|\sstyle=(?:"([^"]*)"|'([^']*)')/gi)
    return [name, [...blocks].map(([, block, doubleQuoted, singleQuoted]) => block ?? doubleQuoted ?? singleQuoted).join("\n")]
  }),
]

test.each(styles)("%s uses tokens for colors and lengths", (_name, css) => {
  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(?:^|[;{])\s*([\w-]+)\s*:\s*([^;}]+)/g)
  for (const [, property, value] of declarations) {
    const declaration = `${property}: ${value.trim()}`
    expect(value, declaration).not.toMatch(/#[\da-f]{3,8}\b|\b(?:oklch|rgba?|hsla?|color-mix)\s*\(/i)
    expect(value, declaration).not.toMatch(/(?:\d|\.)\d*(?:px|rem|em)\b/i)
    for (const [, token] of value.matchAll(/var\(\s*(--[\w-]+)/g)) {
      expect(tokenNames, declaration).toContain(token)
    }
  }
})
