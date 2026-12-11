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
  patchrightImportUrl = new URL(entry, packageUrl).href
  return patchrightImportUrl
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
