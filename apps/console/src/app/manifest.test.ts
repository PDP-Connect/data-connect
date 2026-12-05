// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import manifest from "./manifest.ts"

// Risk: Chrome on Android mints an installed app (a WebAPK) only when the manifest names raster icons. With only
// an SVG it adds a plain shortcut that shows as "Web App". Oracle: the manifest the console serves, and the files
// it points at.

const PUBLIC = new URL("../../public", import.meta.url)

async function pngSize(src: string): Promise<{ height: number; width: number }> {
  const bytes = await readFile(new URL(`.${src}`, `${PUBLIC.href}/`))
  assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG", `${src} is a PNG`)
  return { height: bytes.readUInt32BE(20), width: bytes.readUInt32BE(16) }
}

test("the manifest has 192 and 512 PNG icons, a 512 maskable one, and keeps the SVG", async () => {
  const icons = manifest().icons ?? []
  const png = icons.filter((icon) => icon.type === "image/png")
  const find = (sizes: string, purpose: string) => png.find((icon) => icon.sizes === sizes && icon.purpose === purpose)
  const any192 = find("192x192", "any")
  const any512 = find("512x512", "any")
  const maskable = find("512x512", "maskable")
  assert.ok(any192, "a 192x192 PNG icon")
  assert.ok(any512, "a 512x512 PNG icon")
  assert.ok(maskable, "a 512x512 maskable PNG icon")
  assert.ok(icons.some((icon) => icon.type === "image/svg+xml" && icon.src === "/brand/dataconnect-mark.svg"), "the SVG stays")
  // Each declared size is the real size of the file it points at.
  for (const icon of [any192, any512, maskable]) {
    const size = await pngSize(icon.src)
    assert.equal(`${size.width}x${size.height}`, icon.sizes, icon.src)
  }
})

test("the installed name is the product's, and the description does not call it a desktop app", () => {
  const { description, name, short_name: shortName } = manifest()
  assert.equal(name, "DataConnect")
  assert.equal(shortName, "DataConnect")
  assert.ok(description)
  assert.doesNotMatch(description, /desktop/i)
})
