// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The DataConnect version is written in two files: the desktop app's own
 * configuration, and the product identity that Settings and support text show
 * on every install, a Docker server included. Set and read them together.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const TAURI_CONFIG = "src-tauri/tauri.conf.json"
export const PRODUCT_IDENTITY =
  "reference-implementation/vendor/brand-react/src/product-identity.ts"

const SHOWN_VERSION = /^( {2}version: ")([^"]*)(",)$/gm

function shownVersion(source) {
  const found = [...source.matchAll(SHOWN_VERSION)]
  if (found.length !== 1) {
    throw new Error(`Expected one version in ${PRODUCT_IDENTITY}, found ${found.length}`)
  }
  return found[0][2]
}

export function readProductVersions(root = ".") {
  return {
    configVersion: JSON.parse(readFileSync(join(root, TAURI_CONFIG), "utf8")).version,
    shownVersion: shownVersion(readFileSync(join(root, PRODUCT_IDENTITY), "utf8")),
  }
}

export function setProductVersion(version, root = ".") {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected X.Y.Z")
  const configPath = join(root, TAURI_CONFIG)
  const identityPath = join(root, PRODUCT_IDENTITY)
  const config = JSON.parse(readFileSync(configPath, "utf8"))
  const identity = readFileSync(identityPath, "utf8")
  shownVersion(identity)
  config.version = version
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  writeFileSync(identityPath, identity.replace(SHOWN_VERSION, `$1${version}$3`))
}
