// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Proves the release design by execution: registry-state classification,
// the publish-ordering barrier and its propagation budget, the workflow
// wiring, and resolve-release-version's
// decide() — which always resolves to an ordinary release and additionally
// reports a partially-published newest tag as superseded rather than
// repairing it: a partial prior version is named in the log and left for
// the next release to supersede.
//
// The registry is exercised through a stub `npm` on PATH that emits npm's
// REAL error and success shapes (verified against the live registry: a
// genuine miss emits `npm error code E404`, and `npm view <spec> version
// --json` answers with a JSON array like ["2.2.1"], not a bare string).
// Nothing here contacts the network, and nothing here publishes.

import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"

import {
  RegistryUnknownError,
  isRegistryMissingError,
  normalizeVersion,
} from "./release-registry-state.js"
import { awaitPublished } from "./verify-release-complete.js"
import { lockstepPackages, publishRootsFromConfig } from "./lockstep-packages.js"
import { barrierFailureMessage, barrierFor } from "./verify-lockstep-dependencies-published.js"

const REPO_ROOT = resolve(__dirname, "..")

// --- stub npm -------------------------------------------------------------

interface StubSpec {
  // package@version -> "published" | "missing" | a raw npm error to emit
  view: Record<string, "published" | "missing" | { error: string; code?: number }>
  // package names whose `npm publish` should fail
  publishFails?: Record<string, string>
}

// Builds a directory containing an `npm` shim that answers `view` from a
// fixture and records every `publish` invocation to a log file.
function makeStubNpm(spec: StubSpec): {
  dir: string
  publishLog: string
  manifestLog: string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), "atomic-npm-"))
  const publishLog = join(dir, "publish.log")
  const manifestLog = join(dir, "manifest.log")
  writeFileSync(publishLog, "")
  writeFileSync(manifestLog, "")
  writeFileSync(join(dir, "spec.json"), JSON.stringify(spec))

  const shim = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs")
const spec = JSON.parse(readFileSync(${JSON.stringify(join(dir, "spec.json"))}, "utf8"))
const argv = process.argv.slice(2)

if (argv[0] === "view") {
  const target = argv[1]
  const state = spec.view[target]
  if (state === "published") {
    const version = target.slice(target.lastIndexOf("@") + 1)
    process.stdout.write(JSON.stringify([version]) + "\\n")
    process.exit(0)
  }
  if (state && typeof state === "object") {
    process.stderr.write(state.error + "\\n")
    process.exit(state.code ?? 1)
  }
  // Real npm's miss shape.
  process.stderr.write("npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/" + target + "\\n")
  process.exit(1)
}

if (argv[0] === "publish") {
  const pkgRoot = argv[1]
  appendFileSync(${JSON.stringify(publishLog)}, pkgRoot + "\\n")
  // Records the manifest EXACTLY as it stands when publish is invoked —
  // which is what npm would pack. This is how the suite sees the
  // prepare-pipeline edits (version, dependency pin) rather than trusting
  // that they were made.
  try {
    const manifest = JSON.parse(readFileSync(process.cwd() + "/" + pkgRoot + "/package.json", "utf8"))
    appendFileSync(${JSON.stringify(manifestLog)}, JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      dependencies: manifest.dependencies || {},
    }) + "\\n")
  } catch (e) {
    appendFileSync(${JSON.stringify(manifestLog)}, JSON.stringify({ error: String(e) }) + "\\n")
  }
  const failures = spec.publishFails || {}
  for (const key of Object.keys(failures)) {
    if (pkgRoot.includes(key)) {
      process.stderr.write(failures[key] + "\\n")
      process.exit(1)
    }
  }
  process.stdout.write("+ published " + pkgRoot + "\\n")
  process.exit(0)
}

process.stderr.write("stub npm: unexpected invocation: " + argv.join(" ") + "\\n")
process.exit(2)
`
  const npmPath = join(dir, "npm")
  writeFileSync(npmPath, shim)
  chmodSync(npmPath, 0o755)

  return {
    dir,
    publishLog,
    manifestLog,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

// An `npm` shim whose `view` answers walk a sequence, so a caller that asks
// once and a caller that retries are distinguishable. Every invocation is
// counted on disk, since the shim runs in its own process.
//
// The shim is POSIX sh using only builtins. The barrier retries up to 8 times,
// and a `#!/usr/bin/env node` shim costs a cold node start (~45 ms CPU) per
// call — enough that, with the CPUs oversubscribed, the retry tests alone
// approached the 5 s per-test timeout. `sh` starts in about a millisecond and
// emits byte-identical output.
function makeSequencedViewNpm(
  answers: ("published" | "missing")[],
  options: { repeatLast?: boolean } = {}
): { dir: string; viewCount: () => number; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "barrier-npm-"))
  const countLog = join(dir, "view.log")
  writeFileSync(countLog, "")

  const fallback = options.repeatLast === true ? answers[answers.length - 1] : "missing"
  const arms = answers.map((answer, index) => `  ${index + 1}) answer=${answer} ;;`).join("\n")
  const quoted = (value: string) => `'${value.replace(/'/g, "'\\''")}'`

  const shim = `#!/bin/sh
if [ "$1" != view ]; then
  printf 'sequenced stub npm: unexpected invocation: %s\\n' "$*" >&2
  exit 2
fi
echo view >> ${quoted(countLog)}
calls=0
while read -r _; do calls=$((calls + 1)); done < ${quoted(countLog)}
case $calls in
${arms}
  *) answer=${fallback} ;;
esac
target=$2
if [ "$answer" = published ]; then
  printf '["%s"]\\n' "\${target##*@}"
  exit 0
fi
# Real npm's miss shape.
printf 'npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/%s\\n' "$target" >&2
exit 1
`
  const npmPath = join(dir, "npm")
  writeFileSync(npmPath, shim)
  chmodSync(npmPath, 0o755)

  return {
    dir,
    viewCount: () => readFileSync(countLog, "utf8").split("\n").filter(Boolean).length,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

// Drives the publish-ordering barrier through its REAL entrypoint — the
// exported `main` that `.releaserc.yaml`'s invocation runs — so the assertion
// lands on the script's own behaviour (argv handling, the registry read, the
// failure path) rather than on the retry primitive it happens to call, or on a
// stub standing in for it.
//
// The wait is passed as a PARAMETER, which is the only reason this can run
// in-process. There is deliberately no environment override and no test-mode
// branch in the script: the delay a release run uses is this function's default,
// and a test that wants a faster retry overrides the VALUE, not the code path.
// The attempt COUNT is left at its real value, so the budget is still spent.
//
// `main` reports through `process.exit`/stdout/stderr because it is a CLI, so
// those three are captured here and restored in `finally`.
async function runBarrier(
  stubDir: string,
  version: string,
  wait: { delayMs?: number } = {},
  dependentRoot = "packages/collector-runtime"
): Promise<{ status: number; stdout: string; stderr: string; sleeps: number[] }> {
  const { main } = await import("./verify-lockstep-dependencies-published.js")

  const previousPath = process.env.PATH
  const previousArgv = process.argv
  const realExit = process.exit
  const realOut = process.stdout.write
  const realErr = process.stderr.write

  let stdout = ""
  let stderr = ""
  let status = 0
  // Every delay the barrier actually asked to wait. Recorded rather than
  // swallowed so a caller can assert WHICH delay the script used — including
  // the real default, when nothing is injected.
  const sleeps: number[] = []

  class ExitSignal extends Error {
    constructor(readonly code: number) {
      super(`process.exit(${code})`)
    }
  }

  process.env.PATH = `${stubDir}:${previousPath ?? ""}`
  process.argv = [
    process.argv[0]!,
    join(REPO_ROOT, "scripts/verify-lockstep-dependencies-published.ts"),
    version,
    dependentRoot,
  ]
  process.exit = ((code?: number) => {
    throw new ExitSignal(code ?? 0)
  }) as typeof process.exit
  process.stdout.write = ((chunk: string) => {
    stdout += chunk
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string) => {
    stderr += chunk
    return true
  }) as typeof process.stderr.write

  try {
    // `delayMs` is forwarded only when the caller set it, so omitting it
    // exercises the script's REAL default. `sleepFn` records instead of
    // waiting, which is what keeps a default-delay assertion fast: the value
    // under test is the number the script chose, not time actually burned.
    await main({
      ...(wait.delayMs === undefined ? {} : { delayMs: wait.delayMs }),
      sleepFn: async ms => {
        sleeps.push(ms)
      },
    })
  } catch (error) {
    if (error instanceof ExitSignal) {
      status = error.code
    } else {
      // A real fault, not the CLI's own exit. Restore first, then surface it.
      process.stdout.write = realOut
      process.stderr.write = realErr
      throw error
    }
  } finally {
    process.env.PATH = previousPath
    process.argv = previousArgv
    process.exit = realExit
    process.stdout.write = realOut
    process.stderr.write = realErr
  }

  return { status, stdout, stderr, sleeps }
}

const V = "2.2.1"
const CP = `@pdpp/connector-protocol@${V}`
const CR = `@pdpp/collector-runtime@${V}`
const LC = `@pdpp/local-collector@${V}`

// --- registry-state classification ---------------------------------------

describe("registry state classification", () => {
  it("treats npm's real E404 line as missing", () => {
    expect(isRegistryMissingError("npm error code E404\nnpm error 404 Not Found")).toBe(true)
  })

  // The defect the signoff on the resume PR identified in the inherited
  // barrier: an unanchored `includes("E404")` misreads a server error whose
  // body quotes E404 as "not published", which is exactly the
  // "I could not tell" -> "not published" collapse the design forbids.
  it("does NOT treat a non-404 error that merely contains the substring E404 as missing", () => {
    expect(isRegistryMissingError("npm error code E500 trace E404")).toBe(false)
    expect(isRegistryMissingError("npm error code EAI_AGAIN retry-after E404")).toBe(false)
  })

  it("treats genuine non-404 failures as unknown, not missing", () => {
    expect(isRegistryMissingError("npm error code E500")).toBe(false)
    expect(isRegistryMissingError("npm error code ETIMEDOUT")).toBe(false)
    expect(isRegistryMissingError("npm error code E401")).toBe(false)
  })

  it("accepts npm's single-element array shape and refuses to flatten a range answer", () => {
    expect(normalizeVersion(["2.2.1"])).toBe("2.2.1")
    expect(normalizeVersion("2.2.1")).toBe("2.2.1")
    // A multi-element answer means the spec resolved as a range; flattening it
    // to the first element would silently answer a question nobody asked.
    expect(normalizeVersion(["2.2.0", "2.2.1"])).toBeNull()
    expect(normalizeVersion({})).toBeNull()
  })
})

// --- wiring ---------------------------------------------------------------

describe("release pipeline wiring", () => {
  const releaserc = readFileSync(join(REPO_ROOT, ".releaserc.yaml"), "utf8")
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/npm-release.yml"), "utf8")

  interface WorkflowStep {
    uses?: string
    run?: string
    with?: Record<string, string>
  }
  interface WorkflowJob {
    needs?: string | string[]
    permissions?: Record<string, string>
    if?: string
    steps?: WorkflowStep[]
  }
  const parsedWorkflow = load(workflow) as { jobs: Record<string, WorkflowJob> }

  it("derives the lockstep packages and their dependencies from .releaserc.yaml", () => {
    expect(lockstepPackages(REPO_ROOT)).toEqual([
      { dependsOn: [], name: "@pdpp/connector-protocol", root: "packages/connector-protocol" },
      { dependsOn: ["@pdpp/connector-protocol"], name: "@pdpp/collector-runtime", root: "packages/collector-runtime" },
      { dependsOn: [], name: "@pdpp/local-collector", root: "packages/local-collector" },
      { dependsOn: [], name: "@pdpp/read-core", root: "reference-implementation/vendor/read-core" },
      { dependsOn: [], name: "@pdpp/cli", root: "reference-implementation/vendor/cli" },
      {
        dependsOn: ["@pdpp/cli", "@pdpp/read-core"],
        name: "@pdpp/mcp-server",
        root: "reference-implementation/vendor/mcp-server",
      },
    ])
  })

  it("refuses an npm step that names no pkgRoot, in either plugin form", () => {
    for (const step of ['"@semantic-release/npm"', '["@semantic-release/npm", {}]']) {
      expect(() => publishRootsFromConfig(`plugins:\n  - ${step}\n`), step).toThrow(/must name its pkgRoot/)
    }
    expect(publishRootsFromConfig('plugins:\n  - ["@semantic-release/npm", { pkgRoot: packages/a }]\n')).toEqual([
      "packages/a",
    ])
  })

  // A dependent published before its dependency is live installs against the
  // previous release (v2.2.1 failed that way). Asserting the ORDER of the
  // parsed plugin list, not mentions in the text, so a comment cannot satisfy it.
  it("publishes every dependency, then its barrier, then the dependent", () => {
    const plugins = (load(releaserc) as { plugins: unknown[] }).plugins
    const npmStep = (root: string) =>
      plugins.findIndex(
        plugin =>
          Array.isArray(plugin) &&
          plugin[0] === "@semantic-release/npm" &&
          (plugin[1] as { pkgRoot?: string }).pkgRoot === root
      )
    const barrierStep = (root: string) =>
      plugins.findIndex(
        plugin =>
          Array.isArray(plugin) &&
          plugin[0] === "@semantic-release/exec" &&
          String((plugin[1] as { publishCmd?: string }).publishCmd ?? "") ===
            `node --import tsx scripts/verify-lockstep-dependencies-published.ts \${nextRelease.version} ${root}`
      )
    const packages = lockstepPackages(REPO_ROOT)
    const dependents = packages.filter(pkg => pkg.dependsOn.length > 0)
    expect(dependents.map(pkg => pkg.name)).toEqual(["@pdpp/collector-runtime", "@pdpp/mcp-server"])
    for (const pkg of dependents) {
      const barrier = barrierStep(pkg.root)
      expect(barrier, `${pkg.name} has a barrier`).toBeGreaterThan(-1)
      expect(barrier).toBeLessThan(npmStep(pkg.root))
      for (const dependency of pkg.dependsOn) {
        const root = packages.find(candidate => candidate.name === dependency)?.root ?? ""
        expect(npmStep(root), `${dependency} publishes before ${pkg.name}'s barrier`).toBeLessThan(barrier)
      }
    }
    // No barrier guards a package with nothing to wait for.
    const barriers = plugins.filter(
      plugin =>
        Array.isArray(plugin) &&
        String((plugin[1] as { publishCmd?: string } | undefined)?.publishCmd ?? "").includes(
          "verify-lockstep-dependencies-published.ts"
        )
    )
    expect(barriers).toHaveLength(dependents.length)
  })

  it("names the dependencies a barrier waits for, and refuses a root with none", () => {
    expect(barrierFor("reference-implementation/vendor/mcp-server", REPO_ROOT)).toEqual({
      dependencies: ["@pdpp/cli", "@pdpp/read-core"],
      dependent: "@pdpp/mcp-server",
    })
    expect(() => barrierFor("packages/local-collector", REPO_ROOT)).toThrow(/guards nothing/)
  })

  // The quality job is the only place a package's own tests run before it
  // publishes; a package added to the stream without a verify step would ship
  // untested.
  it("verifies every lockstep package before publishing it", () => {
    const steps = parsedWorkflow.jobs.quality?.steps ?? []
    const runs = steps.map(step => String(step.run ?? ""))
    for (const pkg of lockstepPackages(REPO_ROOT)) {
      expect(
        runs.some(run => run.includes(pkg.root) || run.includes(pkg.name)),
        `${pkg.name} has a quality step`
      ).toBe(true)
    }
  })

  it("resolves the release mode before any publishing job runs", () => {
    expect(workflow).toContain("scripts/resolve-release-version.ts")
    expect(workflow).toMatch(/needs:\s*\[?resolve-version/)
  })

  // The barrier between connector-protocol's publish and collector-runtime's
  // is the step that actually failed v2.2.1: a single un-retried `npm view`
  // asked once, immediately after a publish, and read propagation lag as
  // "not published".
  it("gives the publish-ordering barrier a propagation budget", async () => {
    expect(releaserc).toContain("scripts/verify-lockstep-dependencies-published.ts")

    // Exercises the real retry primitive the barrier calls, against a stub
    // registry that answers MISSING once and then PUBLISHED — the exact
    // propagation-lag shape that broke v2.2.1. Asserting that the source
    // text mentions `awaitPublished` would not distinguish the call from
    // the two header comments that also name it; a single un-retried
    // lookup has to actually fail this test.
    const stub = makeSequencedViewNpm(["missing", "published"])
    const sleeps: number[] = []
    const previousPath = process.env.PATH
    process.env.PATH = `${stub.dir}:${previousPath}`
    let viewCount: number
    try {
      await awaitPublished("@pdpp/connector-protocol", "9.9.9", {
        delayMs: 10,
        sleepFn: async ms => {
          sleeps.push(ms)
        },
      })
      viewCount = stub.viewCount()
    } finally {
      process.env.PATH = previousPath
      stub.cleanup()
    }

    // Asked twice, not once: it waited out the miss instead of reading
    // propagation lag as "not published".
    expect(viewCount).toBe(2)
    expect(sleeps.length).toBe(1)
    // The injected value, not a default: the primitive waits what it is told.
    expect(sleeps).toEqual([10])
  })

  it("tells an unanswerable registry apart from a genuinely absent package", () => {
    const spec = "@pdpp/connector-protocol@9.9.9"

    // UNKNOWN means the registry did not answer. Reporting it as "not
    // published" would tell the operator the release is missing a package
    // when the truth is that nothing could be determined.
    const unknown = barrierFailureMessage(
      "@pdpp/collector-runtime",
      spec,
      new RegistryUnknownError(spec, "npm error code E500")
    )
    expect(unknown).toContain("UNKNOWN")
    expect(unknown).toContain("E500")
    expect(unknown).not.toContain("isn't live yet")

    const missing = barrierFailureMessage("@pdpp/collector-runtime", spec, new Error("npm error code E404"))
    expect(missing).toContain("isn't live yet")
    expect(missing).not.toContain("UNKNOWN")
    expect(missing).toContain("refusing to publish @pdpp/collector-runtime")
  })

  it("fails the publish-ordering barrier when the package never appears", async () => {
    // The budget must not be an unconditional pass: a package that stays
    // missing for the whole budget still has to stop the release.
    const stub = makeSequencedViewNpm(["missing"], { repeatLast: true })
    const previousPath = process.env.PATH
    process.env.PATH = `${stub.dir}:${previousPath}`
    let raised: unknown
    let viewCount: number
    try {
      await awaitPublished("@pdpp/connector-protocol", "9.9.9", { delayMs: 10, sleepFn: async () => {} })
    } catch (error) {
      raised = error
    } finally {
      viewCount = stub.viewCount()
      process.env.PATH = previousPath
      stub.cleanup()
    }

    expect(raised).toBeInstanceOf(Error)
    expect(String(raised)).toContain("9.9.9")
    expect(viewCount).toBeGreaterThan(1)
  })

  // The three tests above drive `awaitPublished` directly. That proves the
  // primitive retries, but not that the barrier SCRIPT is the thing calling
  // it — and the v2.2.1 incident was a hand-rolled single lookup inside this
  // script, not a collapsed loop inside the primitive. Restoring that script
  // body passes every assertion above. So the barrier is also exercised as
  // the program `.releaserc.yaml` runs, with the stub registry on PATH.
  it("routes the barrier script's own registry read through the retry budget", async () => {
    const stub = makeSequencedViewNpm(["missing", "published"])
    try {
      const result = await runBarrier(stub.dir, "9.9.9", { delayMs: 10 })

      // Asked twice and then succeeded: the script itself waited out the
      // propagation miss rather than reading lag as "not published". This is a
      // genuine MISSING-then-PUBLISHED transition through the real barrier
      // entrypoint against a stub registry — collapse the retry so the script
      // asks once and this goes red.
      expect(stub.viewCount()).toBe(2)
      expect(result.sleeps).toEqual([10])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("confirmed @pdpp/connector-protocol@9.9.9 is live")
    } finally {
      stub.cleanup()
    }
  })

  // The injected wait exists so a test need not burn a real propagation budget.
  // That convenience is also a hazard: an edit could set the default to a test-
  // sized delay and every other test here would still pass, because they all
  // pass their own. So the DEFAULT itself is asserted — against the barrier
  // entrypoint, with nothing injected — and it must be the real 30 seconds.
  it("waits the real 30 seconds by default, with nothing injected", async () => {
    const stub = makeSequencedViewNpm(["missing", "published"])
    try {
      const result = await runBarrier(stub.dir, "9.9.9")

      // The script chose 30_000 on its own. Recorded rather than waited, so
      // asserting the real delay costs no real time.
      expect(result.sleeps).toEqual([30_000])
      expect(result.status).toBe(0)
      expect(stub.viewCount()).toBe(2)
    } finally {
      stub.cleanup()
    }
  })

  // The same default, read at the primitive and as the derived budget, so a
  // change to either the delay or the attempt count has to come here and say so.
  it("derives the propagation budget from the real delay and attempt count", async () => {
    const { PROPAGATION_DELAY_MS, PROPAGATION_BUDGET_MS } = await import("./verify-release-complete.js")

    expect(PROPAGATION_DELAY_MS).toBe(30_000)
    // 8 attempts sleep 7 times = 210s, above the ~180s lag measured for these
    // packages. A budget at or below that lag would fail healthy releases.
    expect(PROPAGATION_BUDGET_MS).toBe(210_000)
    expect(PROPAGATION_BUDGET_MS).toBeGreaterThan(180_000)
  })

  // No environment variable may influence the wait. The previous revision of
  // this step read `PDPP_PROPAGATION_DELAY_MS`, which put a test-only code path
  // in a production script — the same "trust the pipeline's own report" defect
  // class this whole step exists to catch. This test is what keeps it out.
  //
  // This one DOES need a child process, and for a specific reason: an override
  // of this shape is read at module scope, so by the time a test body could set
  // the variable, the read has already happened and an in-process assertion
  // passes no matter what the module does. Verified: re-introducing the override
  // and setting the variable in-test was NOT detected, while the child below
  // fails. The variable must therefore be in the environment BEFORE the module
  // is imported, which only a fresh process can arrange.
  it("ignores the environment when choosing how long to wait", () => {
    const tsxEntry = require.resolve("tsx")
    const probe = `
      import { PROPAGATION_DELAY_MS, PROPAGATION_BUDGET_MS } from ${JSON.stringify(
        join(REPO_ROOT, "scripts/verify-release-complete.ts")
      )}
      process.stdout.write(JSON.stringify({ PROPAGATION_DELAY_MS, PROPAGATION_BUDGET_MS }))
    `
    const dir = mkdtempSync(join(tmpdir(), "propagation-env-"))
    const probePath = join(dir, "probe.mts")
    writeFileSync(probePath, probe)
    try {
      const stdout = execFileSync(process.execPath, ["--import", tsxEntry, probePath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        // Set before the module is imported — the only timing at which a
        // module-scope override could take effect.
        env: { ...process.env, PDPP_PROPAGATION_DELAY_MS: "7" },
      })
      const seen = JSON.parse(stdout) as { PROPAGATION_DELAY_MS: number; PROPAGATION_BUDGET_MS: number }

      // Still the real values: the variable is dead, not merely unread here.
      expect(seen.PROPAGATION_DELAY_MS).toBe(30_000)
      expect(seen.PROPAGATION_BUDGET_MS).toBe(210_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("accepts a live version from the array shape npm 11 answers with", async () => {
    // `npm view <spec> version --json` answers `["9.9.9"]`, not "9.9.9". The
    // barrier's pre-fix body compared that array to the version string and
    // so rejected a version that was genuinely live — reported, absurdly, as
    // `resolved version "9.9.9" does not match expected "9.9.9"`.
    const stub = makeSequencedViewNpm(["published"])
    try {
      const result = await runBarrier(stub.dir, "9.9.9", { delayMs: 10 })

      expect(stub.viewCount()).toBe(1)
      expect(result.status).toBe(0)
      expect(result.stderr).not.toContain("does not match expected")
    } finally {
      stub.cleanup()
    }
  })

  it("stops the release from the barrier script when the package never appears", async () => {
    // Fails closed, as the program and not just as the primitive, naming the
    // package rather than reporting an unanswerable registry.
    const stub = makeSequencedViewNpm(["missing"], { repeatLast: true })
    try {
      const result = await runBarrier(stub.dir, "9.9.9", { delayMs: 10 })

      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("@pdpp/connector-protocol@9.9.9")
      expect(result.stderr).toContain("isn't live yet")
      expect(result.stderr).not.toContain("UNKNOWN")
      // Every attempt in the budget was spent before believing the miss.
      expect(stub.viewCount()).toBe(8)
    } finally {
      stub.cleanup()
    }
  })

  it("runs the quality job before publishing", () => {
    // The release job must depend on quality, or a release could ship an
    // unverified tarball.
    expect(parsedWorkflow.jobs.release.needs).toContain("quality")
  })

  it("verifies the whole lockstep set is live after the release", () => {
    expect(workflow).toContain("scripts/verify-release-complete.ts")
    // Asserted against the PARSED job, not a file-wide substring match: the
    // verification has to run after the actual publish, using the version
    // resolve-version resolved, or it could pass while checking nothing this
    // run published.
    const verifyJob = parsedWorkflow.jobs["verify-release-complete"]
    expect(verifyJob?.needs).toEqual(["resolve-version", "release"])
    const steps = verifyJob?.steps ?? []
    const verifyStep = steps.find(s => String(s.run ?? "").includes("verify-release-complete.ts"))
    expect(verifyStep).toBeDefined()
    expect(String(verifyStep?.run ?? "")).toContain(
      "${{ needs.resolve-version.outputs.new-release-version }}"
    )
  })

  // The superseded report is REPORTING, not a gate: it must be gated on a
  // superseded version existing, or a run with a complete prior release
  // would print a sentence claiming one that does not exist.
  it("reports a superseded version only when there is one", () => {
    const steps = parsedWorkflow.jobs["verify-release-complete"]?.steps ?? []
    const report = steps.find(s => String(s.run ?? "").includes("report-superseded-release.ts"))
    expect(report).toBeDefined()
    expect(String(report?.if ?? "")).toContain(
      "needs.resolve-version.outputs.superseded-version != ''"
    )
  })

  // A forced release rewrites the commit-analyzer's rules and passes every
  // other plugin entry through. If it rewrote or dropped the npm entries, a
  // forced run would publish a different set of packages than an ordinary
  // release — forcing is meant to change which commits count, nothing else.
  it("keeps every npm publish on the forced-release path too", async () => {
    const { buildForcedReleaseConfig } = await import("./forced-release-config.js")
    const cfg = buildForcedReleaseConfig("patch", REPO_ROOT)
    const npmPublishes = cfg.plugins.filter(
      (p: unknown) => Array.isArray(p) && p[0] === "@semantic-release/npm"
    )
    expect(npmPublishes).toHaveLength(lockstepPackages(REPO_ROOT).length)
  })
})

// --- the resolver's decision ----------------------------------------------

// decide() always resolves to an ordinary release; it additionally reports a
// partially-published newest tag as superseded, so the workflow can name what
// a prior interrupted release is missing instead of leaving it undiscovered.
// It had no test at all: the suite only checked that the workflow MENTIONED
// the file, so sabotaging the decision itself — swallowing an UNKNOWN
// registry answer and reporting `release` anyway, or reporting the wrong
// missing set — left the suite green.
describe("resolve-release-version decide()", () => {
  // decide() reads real git tags and the real registry, so it gets a scratch
  // repository and a stubbed npm rather than a mocked module: the thing under
  // test is how it reconciles those two sources.
  // Each tag's commit carries the release config it was cut with, because
  // decide() judges a tag by the packages that config published.
  const THREE_PACKAGE_ROOTS = ["packages/connector-protocol", "packages/collector-runtime", "packages/local-collector"]
  function makeTaggedRepo(
    tags: string[],
    roots: readonly string[] = THREE_PACKAGE_ROOTS,
    laterRoots?: readonly string[]
  ): string {
    const dir = mkdtempSync(join(tmpdir(), "atomic-git-"))
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      })
    git("init", "-q", "-b", "main")
    const commitConfig = (releaseRoots: readonly string[]) => {
      const plugins = releaseRoots.map(root => `  - - "@semantic-release/npm"\n    - pkgRoot: "${root}"`).join("\n")
      writeFileSync(join(dir, ".releaserc.yaml"), `plugins:\n${plugins}\n`)
      for (const root of releaseRoots) {
        mkdirSync(join(dir, root), { recursive: true })
        writeFileSync(join(dir, root, "package.json"), JSON.stringify({ name: `@pdpp/${root.split("/").at(-1)}` }))
      }
      git("add", ".")
      git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "c")
    }
    commitConfig(roots)
    for (const tag of tags) git("tag", tag)
    if (laterRoots) commitConfig(laterRoots)
    return dir
  }

  // Runs decide() in-process with the stubbed npm first on PATH. decide()
  // resolves `npm` and `git` through process.env.PATH at spawn time, so this is
  // the same PATH resolution CI performs, without paying a cold `tsx` child
  // process (~0.45 CPU-s each) per test. A rejection is reported the way the
  // CLI would report it: non-zero status, message on stderr, nothing on stdout.
  async function runDecide(
    repo: string,
    stubDir: string
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const { decide } = await import("./resolve-release-version.js")
    const previousPath = process.env.PATH
    process.env.PATH = `${stubDir}:${previousPath ?? ""}`
    try {
      return { status: 0, stdout: JSON.stringify(await decide(repo)), stderr: "" }
    } catch (error) {
      return { status: 1, stdout: "", stderr: String(error instanceof Error ? error.message : error) }
    } finally {
      process.env.PATH = previousPath
    }
  }

  it("routes a fully published tag to an ordinary release", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`])
    const stub = makeStubNpm({ view: { [CP]: "published", [CR]: "published", [LC]: "published" } })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      const decision = JSON.parse(result.stdout) as { mode: string; reason: string }
      expect(decision.mode).toBe("release")
      expect(decision.reason).toMatch(/fully published/)
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // A partial prior version is reported, not repaired — the next release
  // supersedes it rather than resuming it.
  it("routes a partially published tag to an ordinary release and names what is missing", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`])
    const stub = makeStubNpm({ view: { [CP]: "published", [CR]: "missing", [LC]: "missing" } })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      const decision = JSON.parse(result.stdout) as {
        mode: string
        reason: string
        superseded?: { tag: string; version: string; published: string[]; missing: string[] }
      }
      expect(decision.mode).toBe("release")
      expect(decision.superseded?.version).toBe(V)
      expect(decision.superseded?.tag).toBe(`npm-v${V}`)
      expect(decision.superseded?.missing).toEqual(["@pdpp/collector-runtime", "@pdpp/local-collector"])
      expect(decision.superseded?.published).toEqual(["@pdpp/connector-protocol"])
      expect(decision.reason).toMatch(/The next successful release will supersede it\./)
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // A tag with NOTHING published is not a partial release — there is no
  // partial set to report as superseded, and this is a real behaviour
  // difference the suite previously could not see.
  it("routes a zero-published tag to an ordinary release with nothing superseded", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`])
    const stub = makeStubNpm({ view: { [CP]: "missing", [CR]: "missing", [LC]: "missing" } })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      const decision = JSON.parse(result.stdout) as { mode: string; reason: string }
      expect(decision.mode).toBe("release")
      expect(decision.reason).toMatch(/no published packages/)
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // Today's config publishes six packages, but a tag cut when it published
  // three is complete with those three. Judging it by today's list would
  // report every old release as missing the packages that joined later.
  it("judges a tag by the packages its own config published", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`], THREE_PACKAGE_ROOTS, [...THREE_PACKAGE_ROOTS, "packages/cli"])
    const stub = makeStubNpm({ view: { [CP]: "published", [CR]: "published", [LC]: "published" } })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      const decision = JSON.parse(result.stdout) as { reason: string; superseded?: unknown }
      expect(decision.superseded).toBeUndefined()
      expect(decision.reason).toMatch(/fully published \(3\/3 packages/)
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("treats a repository with no release tag as an ordinary release", async () => {
    const repo = makeTaggedRepo([])
    const stub = makeStubNpm({ view: {} })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      expect((JSON.parse(result.stdout) as { mode: string }).mode).toBe("release")
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // The property the file's header calls SAFETY. A registry outage must not be
  // able to make a COMPLETE release look partial and pull the pipeline into
  // re-publishing something that already shipped.
  it("throws rather than deciding anything when the registry will not answer", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`])
    const stub = makeStubNpm({
      view: {
        [CP]: "published",
        [CR]: { error: "npm error code E500\nnpm error 500 Internal Server Error" },
        [LC]: "missing",
      },
    })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/UNKNOWN/)
      // Decisively: no decision was emitted at all.
      expect(result.stdout).toBe("")
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // The exact misclassification the #100 review found: an E500 whose body
  // happens to quote E404 must stay UNKNOWN, not degrade to "not published".
  it("does not let an E500 quoting E404 masquerade as a missing package", async () => {
    const repo = makeTaggedRepo([`npm-v${V}`])
    const stub = makeStubNpm({
      view: {
        [CP]: "published",
        [CR]: { error: "npm error code E500 trace E404" },
        [LC]: "published",
      },
    })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/UNKNOWN/)
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("picks the newest tag by version order, not lexically", async () => {
    const repo = makeTaggedRepo(["npm-v2.9.0", "npm-v2.10.0"])
    const stub = makeStubNpm({
      view: {
        "@pdpp/connector-protocol@2.10.0": "published",
        "@pdpp/collector-runtime@2.10.0": "missing",
        "@pdpp/local-collector@2.10.0": "missing",
      },
    })
    try {
      const result = await runDecide(repo, stub.dir)
      expect(result.status).toBe(0)
      const decision = JSON.parse(result.stdout) as {
        mode: string
        superseded?: { tag: string; version: string }
      }
      expect(decision.mode).toBe("release")
      // Lexically "npm-v2.9.0" sorts above "npm-v2.10.0"; semantically it does not.
      expect(decision.superseded?.version).toBe("2.10.0")
      expect(decision.superseded?.tag).toBe("npm-v2.10.0")
    } finally {
      stub.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

// --- the line CI prints about a superseded version ------------------------

// The policy's only externally visible artifact when a version is left
// incomplete. If this sentence is wrong or absent, the gap in the registry is
// invisible to everyone reading the release log, which is the one obligation
// Policy 2 accepts in exchange for not repairing the version.
describe("the superseded-version report", () => {
  it("names what is live, what is missing, and which version supersedes it", async () => {
    const { supersededMessage } = await import("./resolve-release-version.js")
    expect(
      supersededMessage(
        {
          tag: `npm-v${V}`,
          version: V,
          published: ["@pdpp/connector-protocol"],
          missing: ["@pdpp/collector-runtime", "@pdpp/local-collector"],
        },
        "2.3.0"
      )
    ).toBe(
      `npm-v${V} is incomplete on npm (connector-protocol only; ` +
        `missing collector-runtime, local-collector) and is superseded by 2.3.0`
    )
  })

  // The workflow hands the script three strings from job outputs. Driving the
  // real entry point proves the wiring produces the sentence above, rather
  // than proving only that the formatter works when called directly.
  it("is what the workflow's reporting step actually prints", () => {
    const tsxEntry = require.resolve("tsx")
    const stdout = execFileSync(
      process.execPath,
      [
        "--import",
        tsxEntry,
        join(REPO_ROOT, "scripts/report-superseded-release.ts"),
        `npm-v${V}`,
        "@pdpp/collector-runtime,@pdpp/local-collector",
        "@pdpp/connector-protocol",
        "2.3.0",
      ],
      { encoding: "utf8" }
    )
    expect(stdout.trim()).toBe(
      `npm-v${V} is incomplete on npm (connector-protocol only; ` +
        `missing collector-runtime, local-collector) and is superseded by 2.3.0`
    )
  })

  // A run with nothing superseded must not print a sentence claiming one.
  // The workflow guards this with an `if:`, and the script refuses too.
  it("refuses to report when no packages are missing", () => {
    const tsxEntry = require.resolve("tsx")
    expect(() =>
      execFileSync(
        process.execPath,
        [
          "--import",
          tsxEntry,
          join(REPO_ROOT, "scripts/report-superseded-release.ts"),
          `npm-v${V}`,
          "",
          "@pdpp/connector-protocol",
          "2.3.0",
        ],
        { encoding: "utf8", stdio: "pipe" }
      )
    ).toThrow()
  })

})

describe("post-release propagation across all packages", () => {
  it("checks missing packages concurrently within one propagation window and names every miss", async () => {
    const { main } = await import("./verify-release-complete.js")
    const { lockstepPackageNames } = await import("./lockstep-packages.js")
    const packages = lockstepPackageNames(REPO_ROOT)
    const stub = makeStubNpm({view:{}})
    const previousPath=process.env.PATH
    const previousArgv=process.argv
    const realExit=process.exit
    const realErr=process.stderr.write
    let stderr="", status=0, active=0, maximum=0, waits=0
    class ExitSignal extends Error { constructor(readonly code:number) { super("exit") } }
    try {
      process.env.PATH=`${stub.dir}:${previousPath ?? ""}`
      process.argv=[process.argv[0]!,"fixture","9.9.9"]
      process.exit=((code?:number)=>{throw new ExitSignal(code ?? 0)}) as typeof process.exit
      process.stderr.write=((chunk:string)=>{stderr+=chunk;return true}) as typeof process.stderr.write
      try {
        await main({delayMs:100,sleepFn:async ms=>{
          waits++;active++;maximum=Math.max(maximum,active)
          await new Promise(resolve=>setTimeout(resolve,ms))
          active--
        }})
      } catch(error) {
        if (!(error instanceof ExitSignal)) throw error
        status=error.code
      }
      expect(packages.length).toBeGreaterThanOrEqual(4)
      expect(status).toBe(1)
      expect(waits).toBe(7*packages.length)
      expect(maximum).toBeGreaterThan(1)
      for(const name of packages) expect(stderr).toContain(name)
      expect(stderr).toContain("INCOMPLETE")
    } finally {
      process.env.PATH=previousPath
      process.argv=previousArgv
      process.exit=realExit
      process.stderr.write=realErr
      stub.cleanup()
    }
  }, 30000)
})
