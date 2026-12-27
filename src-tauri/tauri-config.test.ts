// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("tauri manual-install config", () => {
  it("bundles the target-native Node runtime as a Tauri sidecar", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: {
        externalBin?: string[]
        resources?: Record<string, string>
      }
    }

    expect(document.bundle?.externalBin).toEqual(["binaries/pdpp-node"])
    expect(document.bundle?.resources?.["binaries/pdpp-node-LICENSE"]).toBe(
      "licenses/pdpp-node-LICENSE"
    )
  })

  it("preserves the packaged Playwright browser directory tree", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { resources?: Record<string, string> }
    }

    expect(document.bundle?.resources?.["../playwright-runner/dist/"]).toBe(
      "playwright-runner/dist/"
    )
    expect(
      document.bundle?.resources?.["../playwright-runner/dist/**/*"]
    ).toBeUndefined()
  })

  it("preserves the packaged PDPP runtime directory tree", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { resources?: Record<string, string> }
    }

    expect(document.bundle?.resources?.["../pdpp-runtime/"]).toBe(
      "pdpp-runtime/"
    )
    expect(document.bundle?.resources?.["../pdpp-runtime/**/*"]).toBeUndefined()
  })

  it("bundles the reference implementation as one non-flattened resource root", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { resources?: Record<string, string> }
    }

    expect(
      document.bundle?.resources?.["target/release/reference-stack/ri/"]
    ).toBe("reference-stack/ri/")
    expect(
      document.bundle?.resources?.["target/release/reference-stack/ri/**/*"]
    ).toBeUndefined()
  })

  it("preserves the staged operator console directory tree", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { resources?: Record<string, string> }
    }

    expect(
      document.bundle?.resources?.["target/release/reference-stack/console/"]
    ).toBe("reference-stack/console/")
    expect(
      document.bundle?.resources?.[
        "target/release/reference-stack/console/**/*"
      ]
    ).toBeUndefined()
    expect(
      document.bundle?.resources?.["target/release/reference-stack/ri/"]
    ).toBe("reference-stack/ri/")
    expect(
      document.bundle?.resources?.["target/release/reference-stack/ri/**/*"]
    ).toBeUndefined()
  })

  it("bundles the pinned GitHub and ChatGPT PDPP profiles", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { resources?: Record<string, string> }
    }

    expect(
      document.bundle?.resources?.["../connectors/collection-profiles/"]
    ).toBe("connectors/collection-profiles/")
    expect(
      document.bundle?.resources?.["../connectors/collection-profiles/**/*"]
    ).toBeUndefined()
    expect(document.bundle?.resources?.["../connectors/lock.json"]).toBe(
      "connectors/lock.json"
    )
  })

  it("stages PDPP runtime dependencies before production Tauri packaging", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      build?: { beforeBuildCommand?: string }
    }

    expect(document.build?.beforeBuildCommand).toContain(
      "node scripts/ensure-pdpp-runtime.js"
    )
    expect(document.build?.beforeBuildCommand).toContain(
      "node scripts/ensure-reference-stack.js"
    )
    expect(document.build?.beforeBuildCommand).toContain(
      "node scripts/ensure-console-stack.js --profile release"
    )
  })

  it("declares the Linux tray runtime dependency for Debian bundles", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { linux?: { deb?: { depends?: string[] } } }
    }

    expect(document.bundle?.linux?.deb?.depends).toContain(
      "libayatana-appindicator3-1"
    )
  })

  it("declares the shared libraries the bundled Chromium needs, with Ubuntu 24.04 t64 alternatives", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { linux?: { deb?: { depends?: string[] } } }
    }
    const depends = document.bundle?.linux?.deb?.depends ?? []

    // Names from Playwright's per-distro Chromium list (ubuntu22.04 and
    // ubuntu24.04). Libraries renamed with a t64 suffix on 24.04 need an
    // alternative so one .deb installs on both releases.
    for (const name of ["libnss3", "libnspr4", "libgbm1", "libdrm2"]) {
      expect(depends).toContain(name)
    }
    for (const name of [
      "libasound2",
      "libcups2",
      "libatk1.0-0",
      "libatk-bridge2.0-0",
      "libatspi2.0-0",
    ]) {
      expect(depends).toContain(`${name} | ${name}t64`)
    }
  })

  it("recommends Xvfb for Debian bundles without requiring it", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: {
        linux?: { deb?: { depends?: string[]; recommends?: string[] } }
      }
    }

    // Background syncs show their browser there. Without it the app still
    // installs and works, and the person syncs those sources by hand.
    expect(document.bundle?.linux?.deb?.recommends).toEqual(["xvfb"])
    expect(document.bundle?.linux?.deb?.depends).not.toContain("xvfb")
  })

  it("registers the dataconnect link scheme the provider sign-in return opens", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      plugins?: { "deep-link"?: { desktop?: { schemes?: string[] } } }
    }

    expect(document.plugins?.["deep-link"]?.desktop?.schemes).toEqual(["dataconnect"])
  })

  it("disables updater artifacts and ships no updater endpoint", () => {
    const filePath = resolve(process.cwd(), "src-tauri/tauri.conf.json")
    const document = JSON.parse(readFileSync(filePath, "utf-8")) as {
      bundle?: { createUpdaterArtifacts?: boolean }
      plugins?: {
        updater?: unknown
      }
    }

    expect(document.bundle?.createUpdaterArtifacts).toBe(false)
    expect(document.plugins?.updater).toBeUndefined()
  })

  it("has no active Vana service or update endpoint in shipped defaults", () => {
    const defaultConfigPaths = ["src-tauri/tauri.conf.json"]

    for (const relativePath of defaultConfigPaths) {
      const contents = readFileSync(
        resolve(process.cwd(), relativePath),
        "utf-8"
      )
      expect(contents).not.toMatch(/https?:\/\/[^\s"']*vana\.(?:com|org)/i)
    }
  })

  it("has no hard-coded Vana protocol service in default runtime paths", () => {
    const runtimePaths = [
      "src-tauri/src/unified.rs",
      "src-tauri/src/commands/server.rs",
    ]

    for (const relativePath of runtimePaths) {
      const contents = readFileSync(
        resolve(process.cwd(), relativePath),
        "utf-8"
      )
      expect(contents).not.toMatch(
        /(?:session-relay|data-gateway|account|hydra|frpc\.server|server)\S*\.vana\.org/i
      )
    }
  })
})
