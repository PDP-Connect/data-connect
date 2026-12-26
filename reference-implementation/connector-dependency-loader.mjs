// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const runtimeRootUrl = new URL("../", import.meta.url).href
const runtimeParentUrl = new URL("./server/index.ts", import.meta.url).href

export function connectorChildArgs(connectorPath, loaderBootstrapUrl) {
  return [
    ...(connectorPath.endsWith(".ts") ? ["--import", "tsx/esm"] : []),
    "--import",
    loaderBootstrapUrl,
    connectorPath,
  ]
}

function isBarePackageSpecifier(specifier) {
  return (
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("#") &&
    !/^[A-Za-z][A-Za-z\d+.-]*:/.test(specifier)
  )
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

export async function resolve(specifier, context, nextResolve) {
  const parentURL = context.parentURL
  const isExternalImporter =
    typeof parentURL === "string" && !parentURL.startsWith(runtimeRootUrl)

  if (!isExternalImporter || !isBarePackageSpecifier(specifier)) {
    return nextResolve(specifier, context)
  }

  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error

    // Installed connectors live outside the staged RI tree. Retry a missing
    // bare import from the RI entrypoint so Node applies normal ESM package
    // exports and conditions against the shared, bundled node_modules.
    const shared = await nextResolve(specifier, {
      ...context,
      parentURL: runtimeParentUrl,
    })
    if (specifier !== "patchright") return shared
    return { url: patchrightForConnectors(shared.url), shortCircuit: true }
  }
}
