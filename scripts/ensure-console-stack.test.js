// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  collectOldGenerations,
  findProcessesUsingDirectory,
  flattenPnpmStore,
  parseArgs,
  stageConsoleStack,
} from "./ensure-console-stack.js"
import {
  writeConnectorPackageModules,
  writeConsoleServerBundle,
} from "./staged-console-bundle.fixture.mjs"

function createConsoleBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), "pdpp-console-stack-"))
  const standalone = join(
    root,
    "apps",
    "console",
    ".next",
    "standalone",
    "apps",
    "console"
  )
  mkdirSync(join(standalone, ".next"), { recursive: true })
  mkdirSync(join(root, "apps", "console", ".next", "static"), {
    recursive: true,
  })
  mkdirSync(join(root, "apps", "console", "public"), { recursive: true })
  writeFileSync(join(standalone, "server.js"), "generated server")
  writeFileSync(join(standalone, "package.json"), "{}\n")
  writeFileSync(
    join(root, "apps", "console", ".next", "static", "app.js"),
    "static"
  )
  writeFileSync(
    join(root, "apps", "console", "public", "favicon.svg"),
    "public"
  )
  const manifestsDirectory = join(
    root,
    "node_modules",
    "@pdpp",
    "polyfill-connectors",
    "manifests"
  )
  mkdirSync(manifestsDirectory, { recursive: true })
  writeFileSync(join(manifestsDirectory, "ynab.json"), "{}")
  writeConnectorPackageModules(
    join(root, "node_modules", "@pdpp", "polyfill-connectors")
  )
  writeConsoleServerBundle(standalone)
  return root
}

describe("ensure console stack", () => {
  it("parses and validates a Tauri profile", () => {
    expect(parseArgs(["--profile", "debug"], {})).toEqual({ profile: "debug" })
    expect(() => parseArgs(["--profile", "../release"], {})).toThrow(
      /invalid Tauri profile/
    )
  })

  it("builds the console through its workspace script and stages the complete runtime tree", () => {
    const root = createConsoleBuildFixture()
    const calls = []
    try {
      const result = stageConsoleStack({
        build: true,
        env: { CI: "1" },
        profile: "release",
        projectRoot: root,
        spawn: (...args) => {
          calls.push(args)
          return { status: 0 }
        },
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toEqual([
        "pnpm",
        ["--dir", "apps/console", "run", "build"],
        expect.objectContaining({
          cwd: root,
          env: { CI: "1", NODE_ENV: "production" },
          shell: false,
          stdio: "inherit",
        }),
      ])
      expect(
        readFileSync(
          join(result.stageDirectory, "apps/console/server.js"),
          "utf8"
        )
      ).toBe("generated server")
      expect(
        readFileSync(
          join(result.stageDirectory, "apps/console/.next/static/app.js"),
          "utf8"
        )
      ).toBe("static")
      expect(
        readFileSync(
          join(result.stageDirectory, "apps/console/public/favicon.svg"),
          "utf8"
        )
      ).toBe("public")
      expect(
        readFileSync(join(result.stageDirectory, "launch.mjs"), "utf8")
      ).toContain('resolve(stageDirectory, "apps/console/server.js")')
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("stages the connector manifests package so the packaged console is self-contained", () => {
    const root = createConsoleBuildFixture()
    try {
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const stagedManifestsDirectory = join(
        result.stageDirectory,
        "apps",
        "console",
        "node_modules",
        "@pdpp",
        "polyfill-connectors",
        "manifests"
      )
      expect(
        readFileSync(join(stagedManifestsDirectory, "ynab.json"), "utf8")
      ).toBe("{}")
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("stages the connector package modules the bundled runtime requires", () => {
    const root = createConsoleBuildFixture()
    try {
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const stagedPackageDirectory = join(
        result.stageDirectory,
        "apps/console/node_modules/@pdpp/polyfill-connectors"
      )
      for (const modulePath of [
        "src/static-secret-credential-capture.js",
        "src/credential-probe.js",
      ]) {
        expect(existsSync(join(stagedPackageDirectory, modulePath))).toBe(true)
      }
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("fails fast if a connector package module the console requires is not installed", () => {
    const root = createConsoleBuildFixture()
    try {
      rmSync(
        join(
          root,
          "node_modules/@pdpp/polyfill-connectors/src/credential-probe.js"
        )
      )
      expect(() =>
        stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      ).toThrow(/connector package module is missing/)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("fails loudly when the staged console resolves the connector package only from the build checkout", () => {
    // The shipped v0.7.59 bundle: webpack wrote the build machine's path into
    // createRequire, so the package resolved on the build machine and nowhere
    // else. The package is installed at the build path here too.
    const root = createConsoleBuildFixture()
    try {
      writeConsoleServerBundle(
        join(root, "apps/console/.next/standalone/apps/console"),
        {
          resolveFrom: join(
            root,
            "reference-implementation/server/polyfill-connectors-runtime.ts"
          ),
        }
      )
      expect(() =>
        stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      ).toThrow(
        /static-secret-credential-capture does not resolve inside the stage.*credential-probe does not resolve inside the stage/
      )
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("stages the simple-icons package when installed, for the layer-2 vendored icon lookup", () => {
    const root = createConsoleBuildFixture()
    try {
      const simpleIconsDirectory = join(root, "node_modules", "simple-icons")
      mkdirSync(join(simpleIconsDirectory, "icons"), { recursive: true })
      mkdirSync(join(simpleIconsDirectory, "data"), { recursive: true })
      writeFileSync(join(simpleIconsDirectory, "package.json"), "{}\n")
      writeFileSync(
        join(simpleIconsDirectory, "data", "simple-icons.json"),
        '[{"title":"GitHub","slug":"github"}]'
      )
      writeFileSync(
        join(simpleIconsDirectory, "icons", "github.svg"),
        "<svg><title>GitHub</title></svg>"
      )
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const stagedSimpleIconsDirectory = join(
        result.stageDirectory,
        "apps",
        "console",
        "node_modules",
        "simple-icons"
      )
      expect(
        readFileSync(join(stagedSimpleIconsDirectory, "icons", "github.svg"), "utf8")
      ).toBe("<svg><title>GitHub</title></svg>")
      expect(
        readFileSync(
          join(stagedSimpleIconsDirectory, "data", "simple-icons.json"),
          "utf8"
        )
      ).toContain("github")
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("degrades quietly (no throw) when simple-icons is not installed", () => {
    const root = createConsoleBuildFixture()
    try {
      expect(() =>
        stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      ).not.toThrow()
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("fails fast if the connector manifests package is not installed", () => {
    const root = createConsoleBuildFixture()
    try {
      rmSync(join(root, "node_modules", "@pdpp", "polyfill-connectors"), {
        force: true,
        recursive: true,
      })
      expect(() =>
        stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      ).toThrow(/connector manifests package/)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  describe("reusing a stage built earlier in the same job", () => {
    function stageTwice({ between = () => {}, env = { CI: "1" }, secondEnv = env } = {}) {
      const root = createConsoleBuildFixture()
      const builds = []
      const spawn = () => {
        builds.push("build")
        return { status: 0 }
      }
      const first = stageConsoleStack({ env, profile: "release", projectRoot: root, spawn })
      const firstManifest = readFileSync(first.manifestPath, "utf8")
      between(root, first)
      let second
      let secondError
      try {
        second = stageConsoleStack({
          env: secondEnv,
          profile: "release",
          projectRoot: root,
          reuseCurrent: true,
          spawn,
        })
      } catch (error) {
        secondError = error
      }
      return { builds, first, firstManifest, root, second, secondError }
    }

    it("records the input hash and skips the build when nothing changed", () => {
      const { builds, first, firstManifest, root, second } = stageTwice()
      try {
        expect(JSON.parse(firstManifest).inputs.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(builds).toHaveLength(1)
        expect(first.reused).toBe(false)
        expect(second.reused).toBe(true)
        expect(readFileSync(second.manifestPath, "utf8")).toBe(firstManifest)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("recognises a staged tree whose directory order differs from the manifest's path order", () => {
      // "a-b/x" sorts before "a/x" as a string, but a walk visits "a" first.
      const root = createConsoleBuildFixture()
      const standalone = join(root, "apps/console/.next/standalone/apps/console")
      for (const directory of ["a", "a-b"]) {
        mkdirSync(join(standalone, directory), { recursive: true })
        writeFileSync(join(standalone, directory, "x.js"), directory)
      }
      let builds = 0
      const spawn = () => {
        builds += 1
        return { status: 0 }
      }
      try {
        const options = { env: { CI: "1" }, profile: "release", projectRoot: root, spawn }
        stageConsoleStack(options)
        const second = stageConsoleStack({ ...options, reuseCurrent: true })
        expect(builds).toBe(1)
        expect(second.reused).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("refuses, without building, when any source the build reads has changed", () => {
      for (const changed of [
        "apps/console/public/favicon.svg",
        "reference-implementation/server/index.ts",
        "packages/collector-runtime/src/index.ts",
        "pnpm-lock.yaml",
      ]) {
        const { builds, root, secondError } = stageTwice({
          between: (fixtureRoot) => {
            mkdirSync(dirname(join(fixtureRoot, changed)), { recursive: true })
            writeFileSync(join(fixtureRoot, changed), `changed ${changed}`)
          },
        })
        try {
          expect(builds, changed).toHaveLength(1)
          expect(secondError?.message, changed).toMatch(/no longer matches/)
        } finally {
          rmSync(root, { force: true, recursive: true })
        }
      }
    })

    it("ignores build output, generated files and installed dependencies when hashing inputs", () => {
      const { builds, root, second } = stageTwice({
        between: (fixtureRoot) => {
          writeFileSync(join(fixtureRoot, "apps/console/.next/BUILD_ID"), "new build")
          // Next writes this gitignored file into the source tree on every build.
          writeFileSync(join(fixtureRoot, "apps/console/next-env.d.ts"), "/// <reference />")
          mkdirSync(join(fixtureRoot, "reference-implementation/node_modules/x"), {
            recursive: true,
          })
          writeFileSync(join(fixtureRoot, "reference-implementation/node_modules/x/i.js"), "x")
          mkdirSync(join(fixtureRoot, "packages/read-core/dist"), { recursive: true })
          writeFileSync(join(fixtureRoot, "packages/read-core/dist/i.js"), "x")
        },
      })
      try {
        expect(builds).toHaveLength(1)
        expect(second.reused).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("refuses, without building, when a build-time environment value differs", () => {
      const { builds, root, secondError } = stageTwice({
        env: { CI: "1", NEXT_PUBLIC_FLAG: "a" },
        secondEnv: { CI: "1", NEXT_PUBLIC_FLAG: "b" },
      })
      try {
        expect(builds).toHaveLength(1)
        expect(secondError?.message).toMatch(/no longer matches/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("does not count the reuse switch itself as an input", () => {
      const { builds, root, second } = stageTwice({
        secondEnv: { CI: "1", PDPP_REUSE_STAGED_STACKS: "1" },
      })
      try {
        expect(builds).toHaveLength(1)
        expect(second.reused).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("refuses, without building, when a staged file was edited, added or removed after staging", () => {
      for (const damage of [
        (stage) => writeFileSync(join(stage, "apps/console/server.js"), "tampered"),
        (stage) => writeFileSync(join(stage, "extra.txt"), "unlisted"),
        (stage) => rmSync(join(stage, "launch.mjs")),
        (stage) => rmSync(join(stage, "manifest.json")),
      ]) {
        const { builds, root, secondError } = stageTwice({
          between: (_root, first) => damage(first.stageDirectory),
        })
        try {
          expect(builds).toHaveLength(1)
          expect(secondError?.message).toMatch(/no longer matches/)
        } finally {
          rmSync(root, { force: true, recursive: true })
        }
      }
    })

    it("never reuses unless asked to", () => {
      const root = createConsoleBuildFixture()
      let builds = 0
      const spawn = () => {
        builds += 1
        return { status: 0 }
      }
      try {
        for (let run = 0; run < 2; run += 1) {
          const result = stageConsoleStack({
            env: { CI: "1" },
            profile: "release",
            projectRoot: root,
            spawn,
          })
          expect(result.reused).toBe(false)
        }
        expect(builds).toBe(2)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("still refuses a reused stage whose connector catalog is empty", () => {
      const { root } = stageTwice()
      try {
        const stageManifests = join(
          root,
          "src-tauri/target/release/reference-stack/console/apps/console/node_modules/@pdpp/polyfill-connectors/manifests"
        )
        // Emptying the catalog also breaks the manifest's hashes, so reuse is
        // declined, and reuse never falls back to a fresh stage.
        rmSync(join(stageManifests, "ynab.json"))
        rmSync(join(root, "node_modules/@pdpp/polyfill-connectors/manifests/ynab.json"))
        expect(() =>
          stageConsoleStack({
            env: { CI: "1" },
            profile: "release",
            projectRoot: root,
            reuseCurrent: true,
            spawn: () => ({ status: 0 }),
          })
        ).toThrow(/no longer matches/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })
  })

  it("replaces stale output and records deterministic sha256 hashes", () => {
    const root = createConsoleBuildFixture()
    try {
      const first = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      writeFileSync(join(first.stageDirectory, "stale.txt"), "must be removed")
      const second = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const manifest = JSON.parse(readFileSync(second.manifestPath, "utf8"))

      expect(manifest.profile).toBe("release")
      expect(manifest.server).toBe("apps/console/server.js")
      expect(manifest.hashes["apps/console/server.js"]).toMatch(
        /^sha256:[0-9a-f]{64}$/
      )
      expect(manifest.hashes["apps/console/server.js"]).toBe(
        `sha256:${createHash("sha256")
          .update(
            readFileSync(join(second.stageDirectory, "apps/console/server.js"))
          )
          .digest("hex")}`
      )
      expect(manifest.hashes["launch.mjs"]).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(manifest.hashes["manifest.json"]).toBeUndefined()
      expect(manifest.hashes["stale.txt"]).toBeUndefined()
      expect(manifest.runtimeEnv).toContain("PDPP_AS_URL")
      expect(manifest.runtimeEnv).toContain("PDPP_RS_URL")
      assert.deepEqual(
        Object.keys(manifest.hashes),
        [...Object.keys(manifest.hashes)].sort()
      )
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  describe.skipIf(process.platform !== "linux")(
    "stale staged-process detection (Linux only, matching findProcessesUsingDirectory's own platform gate)",
    () => {
      it("finds a live process whose cwd is inside the target directory, and stops finding it once stopped", async () => {
        // Confirmed live, 2026-09-19: a next-server process kept running
        // against a directory ensure-console-stack.js had just replaced,
        // serving stale HTML while every static asset 404'd. This proves the
        // detection this fix adds actually sees a real running process by
        // its /proc/<pid>/cwd, not a mock -- the exact mechanism the
        // original bug depended on going undetected.
        const directory = mkdtempSync(join(tmpdir(), "pdpp-stale-process-"))
        try {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
            cwd: directory,
            stdio: "ignore",
          })
          try {
            await new Promise(resolve => setTimeout(resolve, 100))
            expect(findProcessesUsingDirectory(directory)).toContain(child.pid)

            child.kill("SIGTERM")
            await new Promise(resolve => {
              child.once("exit", resolve)
            })
            await new Promise(resolve => setTimeout(resolve, 50))
            expect(findProcessesUsingDirectory(directory)).not.toContain(
              child.pid
            )
          } finally {
            if (!child.killed) child.kill("SIGKILL")
          }
        } finally {
          rmSync(directory, { force: true, recursive: true })
        }
      })

      it("does not match a process whose cwd is merely a sibling with a shared prefix", () => {
        // /a/b-other must not match target /a/b -- a naive string-prefix
        // check without the trailing separator would false-positive here.
        const directory = mkdtempSync(join(tmpdir(), "pdpp-stale-process-"))
        const sibling = `${directory}-other`
        mkdirSync(sibling, { recursive: true })
        try {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
            cwd: sibling,
            stdio: "ignore",
          })
          try {
            expect(findProcessesUsingDirectory(directory)).not.toContain(
              child.pid
            )
          } finally {
            child.kill("SIGKILL")
          }
        } finally {
          rmSync(directory, { force: true, recursive: true })
          rmSync(sibling, { force: true, recursive: true })
        }
      })
    }
  )

  it("fails loudly instead of staging a console with an empty connector manifest catalog", () => {
    const root = createConsoleBuildFixture()
    try {
      const manifestsDirectory = join(
        root,
        "node_modules",
        "@pdpp",
        "polyfill-connectors",
        "manifests"
      )
      rmSync(join(manifestsDirectory, "ynab.json"))
      expect(() =>
        stageConsoleStack({
          build: false,
          profile: "release",
          projectRoot: root,
        })
      ).toThrow(/staged connector manifests directory is empty/)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
  it("keeps a running server's build directory intact across a restage", async () => {
    // Scope correction (2026-09-21): this proves a generation directory is
    // never unlinked by a later restage, which is what makes a build
    // durable on disk. It does NOT prove the shipped app's running server
    // keeps serving coherently, because that server's cwd is the STABLE
    // path, not a generation -- `resolve_staged_root` in unified.rs hands
    // `reference-stack/<sidecar>` to `console_process_spec`'s
    // `cwd: Some(root.to_path_buf())`. Measured for the stable-path case:
    // a relative read after a restage gives ENOENT and an absolute read
    // transparently returns the NEW content, so neither is "the old build,
    // coherently". See the stable-path test below for what is actually
    // guaranteed there.
    const root = createConsoleBuildFixture()
    const stageParent = join(root, "src-tauri", "target", "release", "reference-stack")
    let child
    try {
      stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      const first = readdirSync(stageParent)
        .filter((entry) => entry.startsWith("console-"))
        .map((entry) => join(stageParent, entry))
      expect(first).toHaveLength(1)
      const runningGeneration = first[0]

      // A real process whose cwd is inside that generation, exactly like a
      // staged next-server.
      child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        cwd: runningGeneration,
        stdio: "ignore",
      })
      await new Promise((resolveWait) => setTimeout(resolveWait, 150))

      // Restage with different content, which produces a new generation.
      writeFileSync(
        join(root, "apps", "console", ".next", "static", "app.js"),
        "static-v2"
      )
      stageConsoleStack({ build: false, profile: "release", projectRoot: root })

      expect(
        existsSync(join(runningGeneration, "launch.mjs")),
        "the generation a live server is running from must survive a restage"
      ).toBe(true)
      expect(
        findProcessesUsingDirectory(runningGeneration).includes(child.pid)
      ).toBe(true)
    } finally {
      child?.kill("SIGKILL")
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("preserves a live server at the stable path while publishing a new stable stage", async () => {
    // IMPORTANT SCOPE NOTE, found during independent review, fixed in this
    // same pass: the test above ("keeps a running server's build directory
    // intact...") exercises a process whose cwd is inside a GENERATION
    // directory -- but that is never what actually happens in the shipped
    // app. unified.rs's resolve_staged_root resolves the fixed
    // `reference-stack/<sidecar>` path (this test's `result.stageDirectory`,
    // i.e. the STABLE path), and the Rust supervisor spawns launch.mjs with
    // THAT exact path as its `cwd` (`cwd: Some(root.to_path_buf())` in
    // console_process_spec/ri_process_spec). No real process's cwd is ever
    // `console-<hash>`.
    //
    // Measured directly (2026-09-21, isolated Node repro): a fixed
    // sleep-then-swap did NOT reliably protect a live process at the STABLE
    // path -- a relative-path read from inside such a process fails with
    // ENOENT after an unguarded restage (recursive rmSync unlinks every
    // file, not just the top directory entry), and an absolute-path read
    // instead silently serves the NEW content. Neither is "the old build,
    // coherently." Traced to three real incidents against the actual
    // console, most recently within the hour of this fix --
    // `InvariantError: client reference manifest for route "/connect" does
    // not exist`, a 500 that blocked testing.
    //
    // Publication must preserve the old tree and leave process ownership to
    // the supervisor. A cwd scan cannot prove that the staging command owns
    // the process, so it must never signal it.
    const root = createConsoleBuildFixture()
    let child
    try {
      const first = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const stablePath = first.stageDirectory

      child = spawn(
        process.execPath,
        [
          "-e",
          "setTimeout(() => {}, 30000)",
        ],
        { cwd: stablePath, stdio: "ignore" }
      )
      await new Promise((resolveWait) => setTimeout(resolveWait, 150))
      expect(findProcessesUsingDirectory(stablePath)).toContain(child.pid)

      writeFileSync(
        join(root, "apps", "console", ".next", "static", "app.js"),
        "static-v2-stable-path-case"
      )
      const second = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })

      const previous = readdirSync(dirname(stablePath)).find((entry) => entry.startsWith("console.previous-"))
      expect(previous).toBeDefined()
      expect(findProcessesUsingDirectory(join(dirname(stablePath), previous))).toContain(child.pid)
      expect(readFileSync(join(dirname(stablePath), previous, "apps/console/.next/static/app.js"), "utf8")).toBe("static")
      expect(
        readFileSync(
          join(second.stageDirectory, "apps/console/.next/static/app.js"),
          "utf8"
        )
      ).toBe("static-v2-stable-path-case")
    } finally {
      child?.kill("SIGKILL")
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("publishes the stable path as a real directory, never a symlink", () => {
    // build-prod.js and finalize-linux-appimage.js copy this exact path into
    // the packaged app with cpSync, which PRESERVES symlinks rather than
    // following them -- a symlinked `console` would ship a dangling link
    // inside the bundle. Verified 2026-09-21.
    const root = createConsoleBuildFixture()
    try {
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      expect(lstatSync(result.stageDirectory).isSymbolicLink()).toBe(false)
      expect(lstatSync(result.stageDirectory).isDirectory()).toBe(true)
      expect(existsSync(join(result.stageDirectory, "launch.mjs"))).toBe(true)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("reuses an unchanged generation without removing a process's directory", async () => {
    const root = createConsoleBuildFixture()
    const stageParent = join(root, "src-tauri", "target", "release", "reference-stack")
    const generations = () =>
      readdirSync(stageParent).filter((entry) => entry.startsWith("console-"))
    let child
    try {
      stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      const afterFirst = generations()
      const generationPath = join(stageParent, afterFirst[0])
      const proofPath = join(root, "live-generation-proof.txt")
      child = spawn(
        process.execPath,
        [
          "-e",
          "setTimeout(() => { const fs = require('node:fs'); fs.writeFileSync(process.env.PROOF, fs.existsSync('manifest.json') ? 'preserved' : 'missing') }, 100)",
        ],
        { cwd: generationPath, env: { ...process.env, PROOF: proofPath }, stdio: "ignore" },
      )
      // Identical content restages onto the same generation id rather than
      // replacing the directory an existing process is using.
      stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      await new Promise((resolveWait, rejectWait) => {
        child.once("error", rejectWait)
        child.once("close", resolveWait)
      })
      expect(generations()).toEqual(afterFirst)
      expect(readFileSync(proofPath, "utf8")).toBe("preserved")

      // Keep all generations because the pruner cannot prove that an old
      // generation is unused on every supported platform.
      for (const value of ["v2", "v3", "v4"]) {
        writeFileSync(
          join(root, "apps", "console", ".next", "static", "app.js"),
          value
        )
        stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      }
      expect(generations().length).toBe(4)
    } finally {
      child?.kill("SIGKILL")
      rmSync(root, { force: true, recursive: true })
    }
  })

  it("never prunes a generation a live process is running from", async () => {
    const root = createConsoleBuildFixture()
    const stageParent = join(root, "src-tauri", "target", "release", "reference-stack")
    let child
    try {
      stageConsoleStack({ build: false, profile: "release", projectRoot: root })
      const held = join(
        stageParent,
        readdirSync(stageParent).find((entry) => entry.startsWith("console-"))
      )
      child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        cwd: held,
        stdio: "ignore",
      })
      await new Promise((resolveWait) => setTimeout(resolveWait, 150))

      // keep=0 asks the pruner to remove everything; the held generation
      // must still be refused.
      const removed = collectOldGenerations(stageParent, 0)
      expect(removed).not.toContain(held)
      expect(existsSync(held)).toBe(true)
    } finally {
      child?.kill("SIGKILL")
      rmSync(root, { force: true, recursive: true })
    }
  })
  it("stages a pnpm-style standalone output as a flat tree with no links", () => {
    const root = createConsoleBuildFixture()
    const standaloneRoot = join(root, "apps", "console", ".next", "standalone")
    const store = join(standaloneRoot, "node_modules", ".pnpm")
    const nextPackage = join(store, "next@1.0.0", "node_modules", "next")
    mkdirSync(nextPackage, { recursive: true })
    writeFileSync(join(nextPackage, "package.json"), "{}")
    const appModules = join(standaloneRoot, "apps", "console", "node_modules")
    mkdirSync(appModules, { recursive: true })
    symlinkSync(
      join("..", "..", "..", "node_modules", ".pnpm", "next@1.0.0", "node_modules", "next"),
      join(appModules, "next")
    )
    try {
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      const staged = join(result.stageDirectory, "apps", "console")
      expect(existsSync(join(result.stageDirectory, "node_modules", "next", "package.json"))).toBe(true)
      expect(existsSync(join(result.stageDirectory, "node_modules", ".pnpm"))).toBe(false)
      expect(existsSync(join(staged, "node_modules", "next"))).toBe(false)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
  it("stages from cold with no prior target directory", () => {
    // Lane unifydefault-0921 makes the unified stack the default, so a
    // first launch on a clean machine reaches staging with no
    // reference-stack directory at all. The generation scheme must not
    // assume a previous generation or a pre-existing stable path.
    const root = createConsoleBuildFixture()
    const stageParent = join(root, "src-tauri", "target", "release", "reference-stack")
    try {
      expect(existsSync(stageParent)).toBe(false)
      const result = stageConsoleStack({
        build: false,
        profile: "release",
        projectRoot: root,
      })
      expect(existsSync(join(result.stageDirectory, "launch.mjs"))).toBe(true)
      expect(
        readdirSync(stageParent).filter((entry) => entry.startsWith("console-"))
      ).toHaveLength(1)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  describe("flattenPnpmStore", () => {
    function writePackage(directory) {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, "package.json"), "{}")
    }

    function createStandalone() {
      const root = mkdtempSync(join(tmpdir(), "pdpp-console-flatten-"))
      const store = join(root, "node_modules", ".pnpm")
      writePackage(join(store, "next@1.0.0", "node_modules", "next"))
      writePackage(join(store, "@img+sharp@2.0.0", "node_modules", "@img", "sharp"))
      writePackage(join(store, "styled-jsx@3.0.0", "node_modules", "styled-jsx"))
      // A sibling dependency and the app's own entry are links into the store.
      symlinkSync(
        join("..", "..", "styled-jsx@3.0.0", "node_modules", "styled-jsx"),
        join(store, "next@1.0.0", "node_modules", "styled-jsx")
      )
      mkdirSync(join(root, "apps", "console", "node_modules"), { recursive: true })
      symlinkSync(
        join("..", "..", "..", "node_modules", ".pnpm", "next@1.0.0", "node_modules", "next"),
        join(root, "apps", "console", "node_modules", "next")
      )
      return root
    }

    it("lays each package out at node_modules/<name> with no links left", () => {
      const root = createStandalone()
      try {
        flattenPnpmStore(root)
        for (const name of ["next", "styled-jsx", join("@img", "sharp")]) {
          expect(existsSync(join(root, "node_modules", name, "package.json"))).toBe(true)
          expect(lstatSync(join(root, "node_modules", name)).isSymbolicLink()).toBe(false)
        }
        expect(existsSync(join(root, "node_modules", ".pnpm"))).toBe(false)
        expect(existsSync(join(root, "apps", "console", "node_modules", "next"))).toBe(false)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("does not take pnpm's own entries in a store package's node_modules for packages", () => {
      const root = createStandalone()
      try {
        const store = join(root, "node_modules", ".pnpm")
        // Two store entries each hold a real `.bin`, as pnpm writes when a
        // dependency ships executables. A stray file and a dot file sit beside them.
        for (const id of ["next@1.0.0", "styled-jsx@3.0.0"]) {
          mkdirSync(join(store, id, "node_modules", ".bin"), { recursive: true })
          writeFileSync(join(store, id, "node_modules", ".bin", "tool"), "#!/bin/sh\n")
          writeFileSync(join(store, id, "node_modules", ".modules.yaml"), "layoutVersion: 5\n")
          writeFileSync(join(store, id, "node_modules", "stray.txt"), "not a package")
        }
        flattenPnpmStore(root)
        const flat = readdirSync(join(root, "node_modules")).sort()
        expect(flat).toEqual(["@img", "next", "styled-jsx"])
        expect(existsSync(join(root, "node_modules", "next", "package.json"))).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("leaves a tree with no pnpm store alone", () => {
      const root = mkdtempSync(join(tmpdir(), "pdpp-console-flatten-"))
      try {
        writePackage(join(root, "node_modules", "next"))
        flattenPnpmStore(root)
        expect(existsSync(join(root, "node_modules", "next", "package.json"))).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("fails when one package name occurs in two store entries", () => {
      const root = createStandalone()
      try {
        writePackage(join(root, "node_modules", ".pnpm", "next@9.0.0", "node_modules", "next"))
        expect(() => flattenPnpmStore(root)).toThrow(/two copies of next/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("fails when a link into the store names a package that was not flattened", () => {
      const root = createStandalone()
      try {
        const store = join(root, "node_modules", ".pnpm")
        // The app links a package whose store entry holds no real copy of it
        // (only pnpm's bookkeeping), so flattening finds nothing to put at its place.
        mkdirSync(join(store, "missing@1.0.0", "node_modules", ".bin"), { recursive: true })
        symlinkSync(
          join("..", "..", "..", "node_modules", ".pnpm", "missing@1.0.0", "node_modules", "missing"),
          join(root, "apps", "console", "node_modules", "missing")
        )
        expect(() => flattenPnpmStore(root)).toThrow(/missing/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("fails when a scoped link into the store names a package that was not flattened", () => {
      const root = createStandalone()
      try {
        const store = join(root, "node_modules", ".pnpm")
        mkdirSync(join(store, "@scope+gone@1.0.0", "node_modules", "@scope"), { recursive: true })
        mkdirSync(join(root, "apps", "console", "node_modules", "@scope"), { recursive: true })
        symlinkSync(
          join("..", "..", "..", "..", "node_modules", ".pnpm", "@scope+gone@1.0.0", "node_modules", "@scope", "gone"),
          join(root, "apps", "console", "node_modules", "@scope", "gone")
        )
        expect(() => flattenPnpmStore(root)).toThrow(/@scope\/gone/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("fails when a link into the store is an alias, whose own name would stop resolving", () => {
      const root = createStandalone()
      try {
        const store = join(root, "node_modules", ".pnpm")
        writePackage(join(store, "real@1.0.0", "node_modules", "real"))
        symlinkSync(
          join("..", "..", "..", "node_modules", ".pnpm", "real@1.0.0", "node_modules", "real"),
          join(root, "apps", "console", "node_modules", "alias")
        )
        expect(() => flattenPnpmStore(root)).toThrow(/alias[\s\S]*real|real[\s\S]*alias/)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("leaves a package's own internal link alone", () => {
      const root = createStandalone()
      try {
        const store = join(root, "node_modules", ".pnpm")
        const pkg = join(store, "next@1.0.0", "node_modules", "next")
        mkdirSync(join(pkg, "lib"), { recursive: true })
        mkdirSync(join(pkg, "bin"), { recursive: true })
        writeFileSync(join(pkg, "lib", "cli.js"), "// cli\n")
        symlinkSync(join("..", "lib", "cli.js"), join(pkg, "bin", "foo"))
        flattenPnpmStore(root)
        const kept = join(root, "node_modules", "next", "bin", "foo")
        expect(lstatSync(kept).isSymbolicLink()).toBe(true)
        expect(existsSync(kept)).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("leaves a link inside a package under an app's node_modules alone", () => {
      const root = createStandalone()
      try {
        const pkg = join(root, "apps", "console", "node_modules", "plain")
        mkdirSync(join(pkg, "lib"), { recursive: true })
        mkdirSync(join(pkg, "bin"), { recursive: true })
        writeFileSync(join(pkg, "lib", "cli.js"), "// cli\n")
        symlinkSync(join("..", "lib", "cli.js"), join(pkg, "bin", "foo"))
        flattenPnpmStore(root)
        expect(lstatSync(join(pkg, "bin", "foo")).isSymbolicLink()).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })

    it("does not remove a link that points outside the store", () => {
      const root = createStandalone()
      try {
        symlinkSync("/nonexistent", join(root, "stray-link"))
        flattenPnpmStore(root)
        expect(lstatSync(join(root, "stray-link")).isSymbolicLink()).toBe(true)
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    })
  })
})
