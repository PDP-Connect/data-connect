// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const runtimeRoot = process.env.DATACONNECT_PDPP_RUNTIME_ROOT
if (!runtimeRoot) throw new Error("DATACONNECT_PDPP_RUNTIME_ROOT is required")

const resolveFromRuntime = createRequire(`${runtimeRoot}/package.json`)
let patchrightImportUrl
function resolvePatchrightImport() {
  if (patchrightImportUrl !== undefined) return patchrightImportUrl

  const packageUrl = pathToFileURL(
    resolveFromRuntime.resolve("patchright/package.json")
  )
  const pkg = JSON.parse(readFileSync(fileURLToPath(packageUrl), "utf8"))
  const entry = pkg.exports?.["."]?.import
  if (typeof entry !== "string") {
    throw new Error("Packaged patchright must declare an ESM import entry")
  }
  patchrightImportUrl = patchrightForConnectors(
    new URL(entry, packageUrl).href
  )
  return patchrightImportUrl
}

// Patchright 1.66 changed two calls that released connectors make:
// - evaluate() and evaluateHandle() take isolatedContext in the options, and
//   throw on the fourth argument that carried it before.
// - waitForFunction() runs in an isolated world by default, where the page's
//   own globals are missing, instead of in the page's world.
// The patchright that connectors import keeps the earlier behaviour of both.
// These changed too, but no released connector uses the changed forms, so they
// are not adapted: $eval, $$eval, Locator.waitForFunction, Locator.evaluateAll,
// the fourth argument of evaluate() on a Locator or JSHandle, and the boolean
// third argument of Worker.evaluate.
// Remove this once every released connector uses the new form. The other
// connector loader holds the same code; a test compares the two.
export function keepReleasedPatchrightCalls(chromium) {
  const adapted = new WeakSet()

  const adaptClass = instance => {
    const prototype = Object.getPrototypeOf(instance)
    if (adapted.has(prototype)) return
    adapted.add(prototype)
    for (const method of ["evaluate", "evaluateHandle"]) {
      const original = prototype[method]
      prototype[method] = function (...args) {
        if (typeof args[3] !== "boolean") return original.apply(this, args)
        const [pageFunction, arg, options, isolatedContext] = args
        return original.call(this, pageFunction, arg, {
          ...options,
          isolatedContext,
        })
      }
    }
    const waitForFunction = prototype.waitForFunction
    prototype.waitForFunction = function (pageFunction, arg, options) {
      return waitForFunction.call(this, pageFunction, arg, {
        isolatedContext: false,
        ...options,
      })
    }
  }
  const adaptPage = page => {
    adaptClass(page)
    adaptClass(page.mainFrame())
  }
  const adaptContext = context => {
    context.pages().forEach(adaptPage)
    context.on("page", adaptPage)
  }
  const adaptBrowser = browser => {
    browser.contexts().forEach(adaptContext)
    browser.on("context", adaptContext)
  }

  const adaptResult = (method, adapt) => {
    const original = chromium[method]
    chromium[method] = async function (...args) {
      const result = await original.apply(this, args)
      adapt(result)
      return result
    }
  }
  adaptResult("launchPersistentContext", adaptContext)
  for (const method of ["launch", "connect", "connectOverCDP"]) {
    adaptResult(method, adaptBrowser)
  }
}

function patchrightForConnectors(patchrightUrl) {
  const source = `
    import * as patchright from ${JSON.stringify(patchrightUrl)}
    import { keepReleasedPatchrightCalls } from ${JSON.stringify(import.meta.url)}
    keepReleasedPatchrightCalls(patchright.chromium)
    export * from ${JSON.stringify(patchrightUrl)}
    export default patchright.default
  `
  return `data:text/javascript,${encodeURIComponent(source)}`
}

function resolveExternal(specifier) {
  if (specifier === "p-queue") {
    return pathToFileURL(resolveFromRuntime.resolve(specifier)).href
  }
  if (specifier === "patchright") {
    // createRequire.resolve() selects the require condition, which turns a
    // dynamic ESM import into a CommonJS namespace with chromium only under
    // default. The authoritative ChatGPT runtime destructures chromium, so
    // preserve patchright's declared import condition exactly.
    return resolvePatchrightImport()
  }
}

export async function resolve(specifier, context, nextResolve) {
  const external = resolveExternal(specifier)
  if (external) {
    return {
      url: external,
      shortCircuit: true,
    }
  }
  return nextResolve(specifier, context)
}
