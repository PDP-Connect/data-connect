// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import {
  basename,
  dirname,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from "node:path"
import { load, loadAll } from "js-yaml"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { compilePatterns, workflowPatterns } from "./ci/changed-paths.mjs"

const releaseWorkflowPath = resolve(
  process.cwd(),
  ".github/workflows/release.yml"
)

function readReleaseWorkflow() {
  return readFileSync(releaseWorkflowPath, "utf8")
}

type ReleaseWorkflow = {
  on: {
    push: { branches: string[]; paths: string[] }
  }
  concurrency: { group: string; "cancel-in-progress": boolean }
  jobs: { build: { steps: { run?: string; "working-directory"?: string }[] } }
}

// What a pull request or merge group must change for the installers to build:
// the path list of the workflow's changed-paths job.
function pullRequestPaths() {
  const paths = workflowPatterns(load(readReleaseWorkflow()) as never)
  if (paths === null) throw new Error("release.yml has no changed-paths step")
  return paths
}

// pnpm runs these package.json scripts around `pnpm install --frozen-lockfile`.
const NPM_INSTALL_HOOKS = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
]

type BuildCommand = { dir: string; text: string }

// Every shell command the installer build runs: the `run:` steps, Tauri's
// beforeBuildCommand, and the package.json scripts they reach (`pnpm run x`
// with its pre and post hooks, and the install hooks that `pnpm install --frozen-lockfile` runs),
// each resolved against the package.json of the directory it runs in.
function commandsRunByInstallerBuild(workflow: ReleaseWorkflow) {
  const tauriConfig = JSON.parse(
    readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")
  ) as { build: { beforeBuildCommand: string } }
  const pending: BuildCommand[] = workflow.jobs.build.steps.flatMap(step =>
    step.run ? [{ dir: step["working-directory"] ?? ".", text: step.run }] : []
  )
  pending.push({ dir: ".", text: tauriConfig.build.beforeBuildCommand })
  const commands: BuildCommand[] = []
  const expanded = new Set<string>()
  for (let command = pending.pop(); command; command = pending.pop()) {
    commands.push(command)
    const { scripts = {} } = JSON.parse(
      readFileSync(resolve(process.cwd(), command.dir, "package.json"), "utf8")
    ) as { scripts?: Record<string, string> }
    const expand = (name: string) => {
      const key = `${command.dir}:${name}`
      if (!scripts[name] || expanded.has(key)) return
      expanded.add(key)
      pending.push({ dir: command.dir, text: scripts[name] })
    }
    for (const match of command.text.matchAll(/\bpnpm\s+run\s+([\w:-]+)/g)) {
      expand(`pre${match[1]}`)
      expand(match[1])
      expand(`post${match[1]}`)
    }
    if (/\bpnpm\s+install\b/.test(command.text)) NPM_INSTALL_HOOKS.forEach(expand)
  }
  return commands
}

// Source files tsc type-checks in the frontend build (`tsc -b`): the tsconfig
// include lists plus everything they import, as the compiler resolves it.
// Imported data files are not counted; the filter never covered them.
function filesTypeCheckedByInstallerBuild() {
  const files = new Set<string>()
  for (const config of ["tsconfig.app.json", "tsconfig.node.json"]) {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      resolve(process.cwd(), config),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: diagnostic => {
          throw new Error(
            ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
          )
        },
      }
    )
    if (!parsed) throw new Error(`Cannot read ${config}`)
    const program = ts.createProgram(parsed.fileNames, parsed.options)
    for (const source of program.getSourceFiles()) {
      const file = relative(process.cwd(), source.fileName)
      if (
        /\.[cm]?[jt]sx?$/.test(file) &&
        !file.startsWith("..") &&
        !file.split(sep).includes("node_modules")
      ) {
        files.add(file.split(sep).join("/"))
      }
    }
  }
  return files
}

// Repository files a pull-request installer build uses. Seeds: every script a
// build command runs with node or bash (resolved against the command's
// working directory), plus every file tsc type-checks. From each script,
// followed transitively: its relative imports, and any file under scripts/
// it names in a string (a child process it spawns, a file it copies into the
// bundle). Comment-only lines are ignored. A seed that does not exist throws,
// naming it.
function filesRunByInstallerBuild() {
  const workflow = load(readReleaseWorkflow()) as ReleaseWorkflow
  const pending = commandsRunByInstallerBuild(workflow).flatMap(
    ({ dir, text }) =>
      [...text.matchAll(/\b(?:node|bash)\s+(?:--test\s+)?(scripts\/[\w./-]+)/g)].map(match =>
        join(dir, match[1])
      )
  )
  const seen = new Set<string>()
  const exists = (file: string) => existsSync(resolve(process.cwd(), file))
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(resolve(process.cwd(), file), "utf8")
      .split("\n")
      .filter(line => !/^\s*(?:\/\/|\/\*|\*|#)/.test(line))
      .join("\n")
    for (const match of source.matchAll(
      /\b(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g
    )) {
      // An import-looking string inside generated code may name nothing.
      const base = join(dirname(file), match[1])
      const target = [
        base,
        ...[".js", ".mjs", ".cjs", ".ts"].map(e => base + e),
      ]
      pending.push(...target.filter(exists).slice(0, 1))
    }
    if (file.startsWith("scripts/")) {
      for (const match of source.matchAll(
        /(?:scripts\/)?([\w-]+(?:\.[\w-]+)*\.(?:mjs|cjs|js|ts|sh))\b/g
      )) {
        if (exists(join("scripts", match[1])))
          pending.push(join("scripts", match[1]))
      }
    }
  }
  for (const file of filesTypeCheckedByInstallerBuild()) seen.add(file)
  return [...seen].sort()
}

// A file the path list includes, matched as the changed-paths job matches it.
function includedByPaths(file: string, paths: readonly string[]) {
  return compilePatterns([...paths])(file)
}

function readWorkflowStep(workflow: string, name: string) {
  const marker = `      - name: ${name}\n`
  const start = workflow.indexOf(marker)
  if (start === -1) throw new Error(`Missing workflow step: ${name}`)
  const next = workflow.indexOf("\n      - name: ", start + marker.length)
  const nextJob = workflow
    .slice(start + marker.length)
    .search(/\n  [a-z][\w-]+:\n/)
  const end =
    next === -1
      ? nextJob === -1
        ? workflow.length
        : start + marker.length + nextJob
      : nextJob === -1
        ? next
        : Math.min(next, start + marker.length + nextJob)
  return workflow.slice(start, end)
}

type ScannedPublish = {
  job: string
  build: string
  scan: string
  push: string
  rescan: string
  scanId: string
  archive: string
  // The only `if:` a scan or push step may carry. The dispatch publish filters
  // its matrix per step; the release publish has no step conditions.
  allowedIf?: string
}

const DIGEST_GUARD = '[[ ! "$SCANNED_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]'

// Returns why a publish job could push an image it has not scanned, or []
// when every GHCR write follows a passing full-layer secret scan of the same
// archive. A scan or push step that can "pass" without its script succeeding
// (continue-on-error, if: always(), or the default shell, which has no
// pipefail and so hides the scanner's exit status behind `| tee`) counts too.
function scannedPublishGaps(spec: ScannedPublish) {
  const { job, archive } = spec
  const gaps: string[] = []
  const step = (name: string) => {
    const marker = `      - name: ${name}\n`
    return job.includes(marker) ? readWorkflowStep(job, name) : undefined
  }
  const build = step(spec.build)
  const scan = step(spec.scan)
  const push = step(spec.push)
  const rescan = step(spec.rescan)
  const jobHeader = job.slice(0, job.indexOf("\n    steps:\n"))
  if (jobHeader.includes("continue-on-error"))
    gaps.push("job has continue-on-error")
  if (!build?.includes("push: false")) gaps.push("build step pushes")
  if (!build?.includes(`outputs: type=oci,dest=\${{ runner.temp }}/${archive}`))
    gaps.push("build step does not write the OCI archive")
  // build-args values are recorded verbatim in mode=max provenance, and the
  // scanner skips in-toto layers, so a secret there would be published.
  const buildArgs = build?.match(/\n\s+build-args: \|\n((?:\s{12}.*\n)*)/)?.[1]
  if (buildArgs === undefined || /secrets\.|github\.token/.test(buildArgs))
    gaps.push("build-args carry a secret into provenance")
  if (
    !scan?.includes(
      `check-image-secrets.sh oci-archive "$RUNNER_TEMP/${archive}"`
    )
  )
    gaps.push("no scan of the built archive")
  for (const [label, text] of [
    ["scan", scan],
    ["push", push],
  ] as const) {
    if (text === undefined) continue
    if (text.includes("continue-on-error"))
      gaps.push(`${label} step has continue-on-error`)
    for (const cond of text.match(/^ {8}if: .*$/gm) ?? [])
      if (cond !== `        if: ${spec.allowedIf}`)
        gaps.push(`${label} step has ${cond.trim()}`)
    if (!/^ {8}shell: bash$/m.test(text))
      gaps.push(`${label} step does not use shell: bash`)
  }
  if (!push?.includes(`--preserve-digests oci-archive:/work/${archive}`))
    gaps.push("push does not copy the scanned archive")
  if (!push?.includes('"$pushed" != "$SCANNED_DIGEST"'))
    gaps.push("push does not assert pushed digest equals scanned digest")
  if (
    !push?.includes(
      `SCANNED_DIGEST: \${{ steps.${spec.scanId}.outputs.digest }}`
    )
  )
    gaps.push("push does not take the digest from the scan")
  const guardAt = push?.indexOf(DIGEST_GUARD) ?? -1
  if (guardAt === -1 || guardAt > (push?.indexOf("skopeo copy") ?? -1))
    gaps.push("push does not check the scan digest before skopeo copy")
  if (!rescan?.includes('"docker://$PDPP_IMAGE@$PUSHED_DIGEST"'))
    gaps.push("no re-scan of the pushed digest")
  const order = [build, scan, push, rescan].map(text =>
    text === undefined ? -1 : job.indexOf(text)
  )
  if (order.some((at, n) => at === -1 || (n > 0 && at < order[n - 1])))
    gaps.push("steps are not ordered build, scan, push, re-scan")
  // Any other GHCR write in the job must come after the scan.
  const scanAt = scan === undefined ? job.length : job.indexOf(scan)
  for (const write of [
    "push: true",
    "skopeo copy",
    "docker push",
    "imagetools create",
  ]) {
    const at = job.indexOf(write)
    if (at !== -1 && at < scanAt) gaps.push(`"${write}" before the scan`)
  }
  return gaps
}

function coreImageScanGaps(workflow: string) {
  return scannedPublishGaps({
    job: workflow.slice(
      workflow.indexOf("  publish-core-image:"),
      workflow.indexOf("  clean-install:")
    ),
    build: "Build Core image without pushing",
    scan: "Scan every layer of the built Core image for secret files",
    push: "Push the scanned Core image",
    rescan: "Re-scan the pushed Core image from GHCR by digest",
    scanId: "scan-core",
    archive: "core.oci.tar",
  })
}

const dockerImagesWorkflowPath = resolve(
  process.cwd(),
  ".github/workflows/docker-images.yml"
)

// The manual diagnostic publish writes the same GHCR packages as a release.
function dispatchImageScanGaps(workflow: string) {
  const at = workflow.indexOf("\n  publish:\n")
  return scannedPublishGaps({
    job: at === -1 ? "" : workflow.slice(at + 1),
    build: "Build image without pushing",
    scan: "Scan every layer of the built image for secret files",
    push: "Push the scanned image",
    rescan: "Re-scan the pushed image from GHCR by digest",
    scanId: "scan-image",
    archive: "image.oci.tar",
    allowedIf:
      "github.event.inputs.image == 'all' || github.event.inputs.image == matrix.image",
  })
}

function readWorkflowRunScript(workflow: string, name: string) {
  const step = readWorkflowStep(workflow, name)
  const marker = "        run: |\n"
  const start = step.indexOf(marker)
  if (start === -1)
    throw new Error(`Missing run script for workflow step: ${name}`)
  return step
    .slice(start + marker.length)
    .split("\n")
    .map(line => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
}

function readCleanInstallBashScripts(workflow: string) {
  const cleanInstall = workflow.slice(workflow.indexOf("\n  clean-install:\n"))
  const steps = cleanInstall.split(/\n      - name: /).slice(1)

  return steps.flatMap(step => {
    if (!/^        shell: bash$/m.test(step)) return []
    const marker = "        run: |\n"
    const start = step.indexOf(marker)
    const inline = step.match(/^        run: (.+)$/m)?.[1]
    if (start === -1 && inline === undefined) return []
    const script =
      (start === -1 ? inline : undefined) ??
      step
        .slice(start + marker.length)
        .split("\n")
        .map(line => (line.startsWith("          ") ? line.slice(10) : line))
        .join("\n")
    return [{ name: step.split("\n", 1)[0], script }]
  })
}

// The steps that install and start the packaged app, shared by clean-install
// and add-a-source.
function readInstallAndLaunchSteps() {
  const action = load(
    readFileSync(
      resolve(
        process.cwd(),
        ".github/actions/install-and-launch-app/action.yml"
      ),
      "utf8"
    )
  ) as { runs: { steps: { name: string; shell: string; run: string }[] } }
  return action.runs.steps.map(({ name, shell, run }) => ({
    name,
    shell,
    script: run,
  }))
}

// Values GitHub Actions would substitute into a run script before the runner's
// shell ever sees it. Tests that execute a step's script have to do the same
// substitution, because `${{ ... }}` is not shell syntax -- bash rejects it as a
// bad substitution and the step dies before reaching the behaviour under test.
const ACTIONS_EXPRESSION_VALUES: Record<string, string> = {
  "github.repository": "PDP-Connect/data-connect",
}

const ACTIONS_EXPRESSION_PATTERN = /\$\{\{\s*(.+?)\s*\}\}/g

// Substitutes the expressions in ACTIONS_EXPRESSION_VALUES and throws on any
// other, so a workflow edit that introduces an unmapped expression fails here
// with the expression named rather than as an opaque shell error -- or, worse,
// silently runs a script that no longer matches the real step.
function substituteActionsExpressions(script: string) {
  return script.replace(ACTIONS_EXPRESSION_PATTERN, (match, expression) => {
    const value = ACTIONS_EXPRESSION_VALUES[expression]
    if (value === undefined) {
      throw new Error(
        `Unmapped Actions expression in workflow step script: ${match}. ` +
          `Add "${expression}" to ACTIONS_EXPRESSION_VALUES with the value the test should run against.`
      )
    }
    return value
  })
}

describe("release workflow", () => {
  it("keeps every clean-install Bash script portable across runner shells", () => {
    const scripts = [
      ...readCleanInstallBashScripts(readReleaseWorkflow()),
      ...readInstallAndLaunchSteps().filter(({ shell }) => shell === "bash"),
    ]

    expect(scripts.map(({ name }) => name)).toEqual([
      "Download release installer",
      "Assert owner password not yet set and sidecars serving",
      "Collect evidence",
      "Install and launch (Linux)",
      "Install and launch (macOS)",
    ])

    for (const { name, script } of scripts) {
      expect(script, name).not.toMatch(
        /\b(?:mapfile|readarray|coproc)\b|\bdeclare\s+-[A-Za-z]*[Ang][A-Za-z]*\b|\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,?|\^\^?)[^}]*\}|\bshopt\s+-s\s+globstar|&>>|\|&|;{1,2}&/
      )
      // shasum is absent from Git Bash on windows-latest. The hash step uses
      // Node, which Setup Node provides on all three clean-install runners.
      expect(script, name).not.toMatch(/\bshasum\b/)
      const syntaxCheck = spawnSync("bash", ["-n"], { input: script })
      expect(syntaxCheck.status, `${name}: ${syntaxCheck.stderr}`).toBe(0)
    }

    // Verify the shell commands needed by each runner image stay in steps
    // whose runner provides them. Setup Node provides node everywhere; the
    // hosted images provide gh and Git Bash coreutils; macOS provides its
    // installer tools; windows-latest provides pwsh; macOS provides ps.
    const requiredCommands = [
      [0, ["gh", "mkdir", "node"]],
      [1, ["node"]],
      [2, ["mkdir", "cp", "ls", "pwsh", "ps"]],
      [4, ["mktemp", "hdiutil", "tee", "ditto", "codesign", "open"]],
    ] as const
    for (const [index, commands] of requiredCommands) {
      for (const command of commands) {
        expect(
          scripts[index].script,
          `${scripts[index].name}: ${command}`
        ).toMatch(new RegExp(`\\b${command}\\b`))
      }
    }
    expect(scripts[0].script).toContain("gh release download")
    expect(scripts[2].script).toContain("pwsh -NoProfile")
  })

  // Walking the TypeScript build graph can exceed five seconds inside the mutation sandbox.
  it("builds installers on a pull request only when it changes a file the build uses", { timeout: 15_000 }, () => {
    const paths = pullRequestPaths()
    const files = filesRunByInstallerBuild()

    // A command, an import, an npm script, an install hook, a copied file and
    // a type-checked file, each reached a different way.
    expect(files).toContain("scripts/ensure-reference-stack.js")
    expect(files).toContain("scripts/reference-stack-smoke.mjs")
    expect(files).toContain("scripts/reference-stack-smoke.test.mjs")
    expect(files).toContain("scripts/console-stack-smoke.mjs")
    expect(files).toContain("scripts/console-stack-smoke.test.mjs")
    expect(files).toContain("scripts/resolve-node-binary.mjs")
    expect(files).toContain("scripts/is-main-module.js")
    expect(files).toContain("scripts/check-startup-asset.mjs") // pnpm run build
    expect(files).toContain("scripts/sync-skills.js") // postinstall of pnpm install --frozen-lockfile
    expect(files).toContain("scripts/parent-lifeline.mjs") // copied into the stage
    expect(files).toContain("scripts/lockstep-packages.ts") // type-checked
    expect(files.filter(file => !includedByPaths(file, paths))).toEqual([])

    // The reverse: a scripts/ entry is a file the build uses, or one of these
    // globs, each of which must still match a file the build uses.
    const namedGlobs: Record<string, string> = {
      // tsconfig.node.json includes this directory, so `tsc -b` type-checks it.
      "scripts/mutation-falsification/**": "tsc include",
    }
    const scriptEntries = paths.filter(path => path.startsWith("scripts/"))
    expect(scriptEntries.length).toBeGreaterThan(0)
    for (const entry of scriptEntries) {
      if (/[*?[]/.test(entry)) {
        expect(Object.keys(namedGlobs), entry).toContain(entry)
        expect(
          files.some(file => matchesGlob(file, entry)),
          entry
        ).toBe(true)
      } else {
        expect(files, entry).toContain(entry)
      }
    }
    // A script the build does not use does not start the installer build.
    for (const file of [
      "scripts/check-railway-deploy-env.ts",
      "scripts/check-railway-deploy-env.test.ts",
      "scripts/lib/helper.mjs",
      "scripts/ensure-reference-stack.test.js",
    ]) {
      expect(includedByPaths(file, paths), file).toBe(false)
    }
    // The packaging inputs outside scripts/ still start it.
    for (const file of [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "src-tauri/tauri.conf.json",
      "src-tauri/src/main.rs",
      ".github/workflows/release.yml",
    ]) {
      expect(includedByPaths(file, paths), file).toBe(true)
    }
  })

  it("builds the full installer matrix after a merge into integration, counting all of scripts/", () => {
    const { on } = load(readReleaseWorkflow()) as ReleaseWorkflow
    const outsideScripts = (paths: string[]) =>
      paths.filter(path => !path.startsWith("scripts/"))

    expect(on.push.branches).toEqual(["integration"])
    // Same packaging inputs as a pull request, with every script counted,
    // because that list cannot see a helper reached only through a child
    // process.
    expect(outsideScripts(on.push.paths)).toEqual(
      outsideScripts(pullRequestPaths())
    )
    expect(on.push.paths.filter(path => path.startsWith("scripts/"))).toEqual([
      "scripts/**",
    ])
    for (const file of filesRunByInstallerBuild()) {
      expect(includedByPaths(file, on.push.paths), file).toBe(true)
    }
    expect(
      includedByPaths("scripts/check-railway-deploy-env.ts", on.push.paths)
    ).toBe(true)
  })

  it("queues integration builds and coalesces duplicate checks of a pull request checkout", () => {
    const { concurrency } = load(readReleaseWorkflow()) as unknown as {
      concurrency: { group: string; "cancel-in-progress": string }
    }
    // A direct run has no publish_tag input; GitHub compares that null as equal
    // to '', so the stand-in for a direct run is ''.
    const evaluate = (
      template: string,
      eventName: string,
      runId: number,
      pullRequest?: number,
      publishTag = ""
    ) => {
      const expression = template.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
      const github = {
        event_name: eventName,
        run_id: runId,
        run_attempt: 1,
        base_ref: "integration",
        ref: `refs/pull/${pullRequest}/merge`,
        sha: "checkout",
      }
      const format = (pattern: string, ...values: unknown[]) =>
        pattern.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]))
      return new Function("github", "inputs", "format", `return ${expression}`)(
        github, { publish_tag: publishTag }, format
      )
    }
    const group = (
      eventName: string,
      runId: number,
      pullRequest?: number,
      publishTag?: string
    ) => evaluate(concurrency.group, eventName, runId, pullRequest, publishTag) as string
    const cancels = (eventName: string, publishTag?: string) =>
      evaluate(concurrency["cancel-in-progress"], eventName, 1, 7, publishTag) as boolean

    // GitHub keeps one pending run per group, so a running integration build
    // is never cancelled and the newest head waits behind it.
    expect(cancels("push")).toBe(false)
    expect(group("push", 1)).toBe(group("push", 2))
    // Duplicate initial checks of a pull request checkout share a group.
    expect(cancels("pull_request")).toBe(true)
    expect(group("pull_request", 1, 7)).toBe(group("pull_request", 2, 7))
    expect(group("pull_request", 1, 7)).not.toBe(group("pull_request", 1, 8))
    expect(group("pull_request", 1, 7)).not.toBe(group("push", 1))
    // Any other run, including the release path's call, gets its own group
    // and is never cancelled.
    for (const event of ["release", "workflow_dispatch", "workflow_run"]) {
      expect(cancels(event), event).toBe(false)
      expect(group(event, 1), event).not.toBe(group(event, 2))
      expect(group(event, 1), event).not.toBe(group("push", 1))
    }
    // A publishing call inherits its caller's event. Whatever that event is,
    // the call gets its own group and is never cancelled.
    for (const event of ["push", "pull_request", "workflow_run", "release"]) {
      expect(cancels(event, "v1.2.3"), event).toBe(false)
      expect(group(event, 1, 7, "v1.2.3"), event).not.toBe(group(event, 2, 7, "v1.2.3"))
      expect(group(event, 1, 7, "v1.2.3"), event).not.toBe(group("push", 1))
      expect(group(event, 1, 7, "v1.2.3"), event).not.toBe(group("pull_request", 1, 7))
    }
  })

  it("keeps pull-request installer builds fast without changing release builds", () => {
    const workflow = readReleaseWorkflow()

    // Intel macOS is skipped on pull requests and merge groups only; every other
    // event builds it.
    const intelLeg = workflow.match(
      /^ {10}- \$\{\{ \(github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\) && fromJSON\('\{"artifact_key":"macos-arm64"\}'\) \|\| fromJSON\('(.*)'\) \}\}$/m
    )
    expect(workflow).toContain(
      `        artifact_key: \${{ fromJSON((github.event_name == 'pull_request' || github.event_name == 'merge_group') && '["macos-arm64","linux-x64","windows-x64"]' || '["macos-arm64","macos-x64","linux-x64","windows-x64"]') }}\n`
    )
    expect(intelLeg).not.toBeNull()
    expect(JSON.parse(intelLeg?.[1] ?? "")).toMatchObject({
      platform: "macos-15-intel",
      target: "x86_64-apple-darwin",
      artifact_key: "macos-x64",
      pkg_target: "node22-macos-x64",
    })
    // The Windows installer is packed with zlib, and Linux bundles only the
    // AppImage, on pull requests and merge groups only.
    const build = readWorkflowStep(workflow, "Build unsigned Tauri app")
    expect(build).toContain(
      "${{ matrix.os_family == 'linux' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') && ' --bundles appimage' || '' }}"
    )
    expect(build).toContain(
      "${{ matrix.os_family == 'macos' && ' --bundles app' || '' }}"
    )
    expect(build).toContain(
      "${{ matrix.os_family == 'windows' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') && ' --no-bundle' || '' }}"
    )
    // Every event compiles the app at the release profile: opt-level 1 on
    // pull requests measured no faster (run 48191132410).
    expect(build).not.toContain("opt-level")
    const releaseConfig = JSON.parse(
      readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")
    )
    expect(releaseConfig.bundle.windows.nsis.compression).toBeUndefined()
    expect(releaseConfig.bundle.targets).toEqual(
      expect.arrayContaining(["dmg", "app", "nsis", "appimage", "deb"])
    )

    // Pull requests and merge groups skip the DMG and the deb; the verifier is told so, and
    // every other event keeps both and verifies them.
    const finalize = readWorkflowStep(workflow, "Finalize platform bundles")
    expect(finalize).toContain(
      `PR_BUILD="\${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}"`
    )
    expect(finalize).toMatch(
      /if \[ "\$PR_BUILD" != "true" \]; then\n\s+version=[\s\S]*?node scripts\/create-macos-dmg\.mjs[^\n]*\n\s+fi\n\s+done/
    )
    expect(finalize).toMatch(
      /if \[ "\$PR_BUILD" = "true" \]; then\n\s+verification_args\+=\(--skip-dmg\)\n\s+fi/
    )
    expect(finalize).toMatch(
      /if \[ "\$PR_BUILD" = "true" \]; then\n\s+verification_args\+=\(--skip-deb\)\n\s+fi/
    )
    expect(finalize).toMatch(
      /verification_args\+=\(--skip-installer --unpacked-root "\$unpacked_root"\)/
    )
    // Both verifier shortcuts run the verifier on the produced bundle.
    expect(finalize).toContain(
      'node scripts/verify-bundled-personal-server.mjs "${verification_args[@]}"'
    )
  })

  it("stages and verifies the reference and Console roots once, then reuses them in the Tauri build", () => {
    const workflow = readReleaseWorkflow()
    const tauriConfig = JSON.parse(
      readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")
    )
    // The Tauri beforeBuildCommand still runs the ensure scripts, so a local
    // `tauri build` stages without help. Only the workflow asks them to reuse.
    expect(tauriConfig.build.beforeBuildCommand).toContain(
      "node scripts/ensure-reference-stack.js --profile release"
    )
    expect(tauriConfig.build.beforeBuildCommand).toContain(
      "node scripts/ensure-console-stack.js --profile release"
    )
    expect(tauriConfig.build.beforeBuildCommand).not.toContain("PDPP_REUSE_STAGED_STACKS")

    const build = readWorkflowStep(workflow, "Build unsigned Tauri app")
    expect(build).toContain('PDPP_REUSE_STAGED_STACKS: "1"')
    // Reuse is requested only after the staged roots are built, smoked and
    // verified in this job, and no other step sets it.
    expect(workflow.indexOf("Verify staged reference implementation")).toBeLessThan(
      workflow.indexOf("Build unsigned Tauri app")
    )
    expect(workflow.match(/PDPP_REUSE_STAGED_STACKS/g)).toHaveLength(1)
    for (const step of [
      "Stage reference-stack roots",
      "Smoke staged reference and Console stacks",
      "Verify staged reference implementation",
    ]) {
      expect(readWorkflowStep(workflow, step)).not.toContain("PDPP_REUSE_STAGED_STACKS")
    }
    // Each verification keeps exactly one place in the job.
    expect(workflow.match(/node scripts\/verify-reference-stack\.mjs/g)).toHaveLength(1)
    expect(workflow.match(/node scripts\/ensure-console-stack\.js/g)).toHaveLength(1)
    expect(workflow.match(/node scripts\/ensure-reference-stack\.js/g)).toHaveLength(1)
  })

  it("builds manual-install artifacts on demand without an updater", () => {
    const workflow = readReleaseWorkflow()

    expect(workflow).toContain("workflow_dispatch:")
    expect(workflow).toContain("pull_request:")
    expect(workflow).toContain("Stage verified release artifacts")
    expect(workflow).toContain("Publish complete platform set")
    expect(workflow).toContain("ubuntu-22.04")
    expect(workflow).toContain("windows-latest")
    expect(workflow).toContain("macos-15")
    expect(workflow).toContain("macos-15-intel")
    expect(workflow).toContain(
      "verification_args=(--platform linux --bundle-root"
    )
    expect(workflow).toContain(
      "verification_args=(--platform windows --bundle-root"
    )
    expect(workflow).toContain(
      "verification_args=(--platform macos --expected-arch"
    )
    expect(workflow).toContain("pnpm install --frozen-lockfile")
    expect(workflow).toContain('node-version: "24.24.0"')
    expect(workflow).toContain("Stage Node.js runtime sidecar")
    expect(workflow).toContain(
      'node scripts/stage-pdpp-node.mjs --target "${{ matrix.target }}"'
    )
    expect(workflow).toContain(
      "pnpm run build --require-browser --target ${{ matrix.pkg_target }}"
    )
    expect(workflow).toContain("Stage reference-stack roots")
    const stackSmoke = readWorkflowStep(
      workflow,
      "Smoke staged reference and Console stacks"
    )
    const stageRoots = readWorkflowStep(workflow, "Stage reference-stack roots")
    const stackSmokeTests = readWorkflowStep(
      workflow,
      "Test staged stack smoke helpers"
    )
    expect(workflow.indexOf("Stage reference-stack roots")).toBeLessThan(
      workflow.indexOf("Smoke staged reference and Console stacks")
    )
    expect(stageRoots).toContain("node scripts/ensure-reference-stack.js \\")
    expect(stageRoots).toContain("node scripts/ensure-console-stack.js --profile release")
    expect(workflow.indexOf("Smoke staged reference and Console stacks")).toBeLessThan(
      workflow.indexOf("Verify staged reference implementation")
    )
    expect(stackSmoke).toContain(
      `PDPP_NODE_BINARY="$node_binary" node scripts/reference-stack-smoke.mjs --profile release`
    )
    expect(stackSmoke).toContain(
      `node scripts/console-stack-smoke.mjs --profile release --node-binary "$node_binary"`
    )
    expect(stackSmoke).toContain(
      `node_binary="\${GITHUB_WORKSPACE}/src-tauri/binaries/pdpp-node-\${{ matrix.target }}"`
    )
    expect(stackSmoke).toContain(`node_binary="\${node_binary}.exe"`)
    expect(stackSmokeTests).toContain("node --test scripts/reference-stack-smoke.test.mjs")
    expect(stackSmokeTests).toContain("node --test scripts/console-stack-smoke.test.mjs")
    expect(
      readFileSync(resolve(process.cwd(), "scripts/console-stack-smoke.mjs"), "utf8")
    ).toContain(`argument === "--node-binary"`)
    expect(workflow).toContain(
      "node scripts/ensure-console-stack.js --profile release"
    )
    expect(workflow).toContain("node scripts/ensure-reference-stack.js \\")
    expect(workflow).toContain('--node-binary "$node_binary"')
    expect(workflow).toContain(
      "node scripts/verify-reference-stack.mjs --profile release"
    )
    expect(workflow).toContain("if: inputs.publish_tag != '' || github.event_name == 'release'")
    expect(workflow).not.toMatch(
      /updater|latest\.json|TAURI_SIGNING_PRIVATE_KEY/i
    )
  })

  it("restores dependency caches on every run and saves them only on pushes", () => {
    const workflow = readReleaseWorkflow()
    const { on } = load(workflow) as ReleaseWorkflow
    const setupNode = readWorkflowStep(workflow, "Setup Node.js")
    const restoreCaches = readWorkflowStep(
      workflow,
      "Restore dependency download caches"
    )
    const saveCaches = readWorkflowStep(
      workflow,
      "Save dependency download caches"
    )
    const cacheAction = readFileSync(
      resolve(
        process.cwd(),
        ".github/actions/dependency-download-cache/action.yml"
      ),
      "utf8"
    )
    const rustCache = readWorkflowStep(
      workflow,
      "Cache Rust dependencies and build output"
    )
    const coreImageBuild = readWorkflowStep(
      workflow,
      "Build Core image without pushing"
    )
    const cacheActionPath =
      ".github/actions/dependency-download-cache/action.yml"

    expect(pullRequestPaths()).toContain(cacheActionPath)
    expect(on.push.paths).toContain(cacheActionPath)
    expect(setupNode).toContain(`architecture: \${{ matrix.node_arch }}`)
    expect(setupNode).not.toContain("cache: npm")
    expect(setupNode).toContain("package-manager-cache: false")
    expect(restoreCaches).toContain(
      "uses: ./.github/actions/dependency-download-cache"
    )
    expect(saveCaches).toContain("if: github.event_name == 'push'")
    expect(saveCaches).toContain("save: 'true'")
    expect(cacheAction).toContain(
      `pnpm-store-v1-\${{ runner.os }}-\${{ steps.pnpm-settings.outputs.arch }}-\${{ hashFiles('pnpm-lock.yaml') }}`
    )
    // Every cache save in the shared action must carry its own push guard;
    // one guarded step must not mask an unguarded one.
    const cacheActionSteps = (
      load(cacheAction) as {
        runs: { steps: Array<{ name?: string; uses?: string; if?: string }> }
      }
    ).runs.steps
    const cacheSaveSteps = cacheActionSteps.filter((step) =>
      step.uses?.startsWith("actions/cache/save@")
    )
    expect(cacheSaveSteps.map((step) => step.name)).toEqual([
      "Save pnpm store downloads",
    ])
    for (const step of cacheSaveSteps) {
      expect(step.if, step.name).toMatch(
        /^github\.event_name == 'push' && inputs\.save == 'true' && /
      )
    }
    // actions/cache (restore + post-job save) would write on pull requests.
    expect(
      cacheActionSteps.filter((step) => step.uses?.startsWith("actions/cache@"))
    ).toEqual([])
    expect(rustCache).toContain(
      `save-if: \${{ github.event_name == 'push' }}`
    )
    expect(rustCache).toContain(
      `cache-directories: \${{ matrix.os_family == 'windows' && env.CARGO_BUILD_BUILD_DIR || '' }}`
    )
    expect(coreImageBuild).toContain(
      "github.event_name == 'push' && format('type=gha,mode=max,scope={0}', 'core') || ''"
    )
  })

  it("reuses installed dependency trees, saving them only on integration pushes", () => {
    const workflow = readReleaseWorkflow()
    const { on } = load(workflow) as ReleaseWorkflow
    const stepNames = [
      "Name the installed dependency cache",
      "Restore installed dependencies",
      "Remove a partial restore",
      "Verify restored dependencies",
      "Finish restored frontend dependencies",
      "Restore dependency download caches",
      "Install frontend dependencies",
      "Install playwright-runner dependencies",
      "List installed files",
      "Save installed dependencies",
      "Build playwright-runner",
    ]
    const steps = Object.fromEntries(
      stepNames.map(name => [name, readWorkflowStep(workflow, name)])
    )
    const at = (name: string) => workflow.indexOf(`      - name: ${name}\n`)
    const valid = "steps.installed-dependencies-verify.outputs.valid"
    const ready = "steps.installed-dependencies-ready.outputs.ready"

    // Order: restore, verify and finish a restored tree before any install;
    // every install before the save; the save before anything builds or tests
    // in those trees.
    const order = stepNames.map(at)
    expect(order.every(index => index > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(at("Setup Node.js")).toBeLessThan(order[0] ?? -1)

    // The workflow runs the verify script; a change to it starts the build.
    expect(pullRequestPaths()).toContain(
      "scripts/verify-installed-dependencies.mjs"
    )
    expect(steps["Verify restored dependencies"]).toContain(
      "run: node scripts/verify-installed-dependencies.mjs"
    )

    // Restore on pull requests, merge groups and integration pushes; a release or a manual
    // run installs. The key is exact (no restore-keys) and names the platform,
    // Node version, every lockfile an install reads, and the connector lock.
    // Windows never restores or saves the tree: the cache tar drops pnpm's links there.
    const restore = steps["Restore installed dependencies"]
    expect(restore).toContain("uses: actions/cache/restore@")
    expect(restore).toContain(
      "if: runner.os != 'Windows' && (github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'push') && steps.installed-inputs.outputs.paths != ''"
    )
    expect(restore).not.toContain("restore-keys")
    // A restore error falls back to a full install instead of failing the job,
    // and whatever it left is removed before any install can reuse it.
    expect(restore).toContain("continue-on-error: true")
    const partial = steps["Remove a partial restore"]
    expect(partial).toContain(
      "if: steps.installed-dependencies.outcome != 'skipped' && steps.installed-dependencies.outputs.cache-hit != 'true'"
    )
    expect(partial).toContain(
      "run: node scripts/verify-installed-dependencies.mjs --discard"
    )
    expect(partial).not.toContain("continue-on-error")
    // The onnxruntime install switch changes which binaries pnpm install fetches.
    expect(restore).toContain("-ort-${{ env.ONNXRUNTIME_NODE_INSTALL }}-")
    expect(restore).toContain(
      "installer-dependencies-v5-${{ matrix.artifact_key }}-${{ matrix.platform }}-node${{ steps.installed-inputs.outputs.node }}-"
    )
    for (const input of [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "playwright-runner/pnpm-lock.yaml",
    ]) {
      expect(restore, input).toContain(`'${input}'`)
    }
    expect(steps["Name the installed dependency cache"]).toContain(
      "process.versions.node"
    )
    expect(steps["Name the installed dependency cache"]).toContain(
      "process.arch"
    )

    // Save: integration pushes only, on a miss, as installed.
    const save = steps["Save installed dependencies"]
    expect(save).toContain("uses: actions/cache/save@")
    const list = steps["List installed files"]
    expect(list).toContain("if: runner.os != 'Windows' && github.event_name == 'push' && matrix.artifact_key != 'macos-x64' && steps.installed-dependencies.outputs.cache-hit != 'true'")
    expect(list).toContain("continue-on-error: true")
    expect(list).toContain(
      "run: node scripts/verify-installed-dependencies.mjs --write-installed-files"
    )
    // A tree is saved only with its file list, which the verifier requires.
    expect(save).toContain("if: steps.installed-files.outputs.written == 'true'")
    expect(save).toContain("key: ${{ steps.installed-dependencies.outputs.cache-primary-key }}")
    expect(on.push.branches).toEqual(["integration"])
    expect(workflow).not.toMatch(/uses: actions\/cache@/)

    // The cached paths are the trees pnpm install leaves: the node_modules of every project the root lockfile lists.
    const printed = execFileSync(
      process.execPath,
      ["scripts/verify-installed-dependencies.mjs", "--print-cache-paths"],
      { encoding: "utf8" }
    )
      .trim()
      .split("\n")
    for (const path of [
      "node_modules",
      "playwright-runner/node_modules",
    ]) {
      expect(printed, path).toContain(path)
    }
    // The pinned pnpm's own packages come first as a document of their own; the
    // project's lock is the last one.
    const lock = loadAll(
      readFileSync(resolve(process.cwd(), "pnpm-lock.yaml"), "utf8")
    ).at(-1) as { importers: Record<string, unknown> }
    const projects = Object.keys(lock.importers).filter(key => key !== ".")
    expect(projects.length).toBeGreaterThan(0)
    for (const project of projects) {
      expect(printed, project).toContain(`${project}/node_modules`)
    }
    // Nothing tracked is cached: only node_modules.
    for (const path of printed) {
      expect(path, path).toMatch(/(^|\/)node_modules$/)
    }

    // A miss, a restore the verifier rejects, or a restored tree that fails to
    // finish runs the same commands, with the pnpm store downloads restored.
    for (const [name, command] of [
      ["Install frontend dependencies", "run: pnpm install --frozen-lockfile"],
      ["Install playwright-runner dependencies", "run: pnpm install --frozen-lockfile"],
    ] as const) {
      expect(steps[name], name).toContain(`if: ${ready} != 'true'`)
      expect(steps[name], name).toContain(command)
    }
    expect(steps["Install playwright-runner dependencies"]).toContain(
      "working-directory: playwright-runner"
    )
    expect(workflow).not.toContain(`${valid} != 'true'`)
    // A hit still does what pnpm install does besides unpacking. A failure there
    // falls back to the installs instead of failing the job; `ready` is set
    // only after every command succeeded.
    const finish = steps["Finish restored frontend dependencies"]
    expect(finish).toContain("id: installed-dependencies-ready")
    expect(finish).toContain(`if: ${valid} == 'true'`)
    expect(finish).toContain("continue-on-error: true")
    expect(finish).toMatch(
      /pnpm --recursive --if-present run prepare\n\s+pnpm run postinstall\n\s+echo "ready=true" >> "\$GITHUB_OUTPUT"\n/
    )
    // Builds run on every path; the bundled personal-server is gone.
    expect(workflow).not.toContain("working-directory: personal-server")
    expect(steps["Build playwright-runner"]).not.toContain("if:")
    expect(steps["Build playwright-runner"]).toContain("--require-browser")

    // The download cache is skipped when a restored tree is ready, and replaced by
    // the tree on macOS and Windows. Linux keeps saving it: the reference test
    // lanes read the same key. A run that restored a tree never saves it.
    expect(steps["Restore dependency download caches"]).toContain(
      `store-downloads: \${{ ${ready} != 'true' }}`
    )
    const saveDownloads = readWorkflowStep(
      workflow,
      "Save dependency download caches"
    )
    expect(saveDownloads).toContain(
      `store-downloads: \${{ matrix.os_family == 'linux' && ${ready} != 'true' }}`
    )
    const cacheAction = readFileSync(
      resolve(process.cwd(), ".github/actions/dependency-download-cache/action.yml"),
      "utf8"
    )
    expect(cacheAction).toContain("if: inputs.store-downloads != 'false'")
    expect(cacheAction).toContain(
      "inputs.save == 'true' && inputs.store-downloads != 'false' && steps.pnpm-cache.outputs.cache-hit != 'true'"
    )
  })

  it("puts Windows Cargo caches on a Dev Drive", () => {
    const workflow = readReleaseWorkflow()
    const devDrive = readWorkflowStep(workflow, "Setup Windows Dev Drive")
    const targetLink = readWorkflowStep(
      workflow,
      "Link Windows Cargo target to Dev Drive"
    )

    expect(devDrive).toContain(
      "samypr100/setup-dev-drive@562171fe8df7401fdf582d766cd3b6ab80d5b1a0"
    )
    expect(devDrive).toContain("CARGO_HOME,{{ DEV_DRIVE }}\\cargo")
    expect(devDrive).toContain("CARGO_TARGET_DIR,{{ DEV_DRIVE }}\\target")
    expect(devDrive).toContain(
      "CARGO_BUILD_BUILD_DIR,{{ DEV_DRIVE }}\\t"
    )
    // pnpm's store stays on the workspace drive: it hard-links packages into
    // node_modules, and a store on another drive makes it copy them instead.
    expect(devDrive).not.toContain("NPM_CONFIG_CACHE")
    expect(targetLink).toContain("New-Item -ItemType Junction")
  })

  it("does no macOS signing or notarization and has no Vana or Corsali release dependency", () => {
    const workflow = readReleaseWorkflow()
    const unsignedBuild = readWorkflowStep(workflow, "Build unsigned Tauri app")
    const finalizeBundles = readWorkflowStep(
      workflow,
      "Finalize platform bundles"
    )
    const removeGeneratedDmgs = `find "$bundle_root/dmg" -maxdepth 1 -type f -name '*.dmg' -delete`

    // A downstream signer signs the attested DMG. This repository holds no
    // Apple credentials and has no second, dormant signing path.
    expect(workflow).not.toMatch(/secrets\.APPLE_|APPLE_SIGNING_IDENTITY/)
    expect(workflow).not.toContain("apple-signing-availability")
    expect(workflow).not.toMatch(/codesign --force|notarytool|stapler/)
    expect(workflow).not.toMatch(/security (?:create|import|delete)-keychain/)
    expect(workflow).not.toContain("--verify-code-signature")
    expect(workflow).not.toContain("Build signed Tauri app")
    expect(unsignedBuild).not.toMatch(/^\s+if:/m)
    expect(finalizeBundles).not.toContain("env:")
    // The signer applies these entitlements under the hardened runtime.
    for (const path of [
      "playwright-runner/entitlements.plist",
    ]) {
      const entitlements = readFileSync(resolve(process.cwd(), path), "utf8")
      expect(entitlements, path).toContain("com.apple.security.cs.allow-jit")
    }
    expect(workflow).toContain(
      "node scripts/create-macos-dmg.mjs --volume-name DataConnect"
    )
    expect(finalizeBundles).toContain(removeGeneratedDmgs)
    expect(finalizeBundles.indexOf(removeGeneratedDmgs)).toBeLessThan(
      finalizeBundles.indexOf("node scripts/create-macos-dmg.mjs")
    )
    expect(workflow).toContain("verify-release-ref.mjs --release-tag")
    expect(workflow).not.toContain("VITE_PRIVY_APP_ID")
    expect(workflow).not.toContain("VITE_PRIVY_CLIENT_ID")
    expect(workflow).not.toMatch(/msi\/\*\.msi/i)
    expect(workflow).not.toMatch(/vana\.(?:com|org)|corsali/i)
  })

  it("restores the Chromium framework symlinks after Tauri, before the DMG", () => {
    const finalizeBundles = readWorkflowStep(
      readReleaseWorkflow(),
      "Finalize platform bundles"
    )
    const copyCommand =
      'cp -R playwright-runner/dist/browsers "$browsers_destination"'
    const start = finalizeBundles.indexOf("browsers_destination=")
    const end = finalizeBundles.indexOf(copyCommand) + copyCommand.length
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(end).toBeLessThan(
      finalizeBundles.indexOf("node scripts/create-macos-dmg.mjs")
    )

    const root = mkdtempSync(join(tmpdir(), "release-browsers-"))
    try {
      const frameworkPath = join(
        "chromium-1243",
        "chrome-mac-arm64",
        "Google Chrome for Testing.app",
        "Contents",
        "Frameworks",
        "F.framework"
      )
      // playwright-runner's build output keeps the upstream links.
      const built = join(root, "playwright-runner", "dist", "browsers")
      mkdirSync(join(built, frameworkPath, "Versions", "1.0"), {
        recursive: true,
      })
      writeFileSync(join(built, frameworkPath, "Versions", "1.0", "F"), "bin")
      symlinkSync("1.0", join(built, frameworkPath, "Versions", "Current"))
      symlinkSync("Versions/Current/F", join(built, frameworkPath, "F"))
      // Tauri's copy: no links, the binary copied to the root.
      const app = join(root, "DataConnect.app")
      const packaged = join(
        app,
        "Contents/Resources/playwright-runner/dist/browsers",
        frameworkPath
      )
      mkdirSync(join(packaged, "Versions", "1.0"), { recursive: true })
      writeFileSync(join(packaged, "Versions", "1.0", "F"), "bin")
      writeFileSync(join(packaged, "F"), "bin")

      execFileSync(
        "bash",
        ["-euo", "pipefail", "-c", finalizeBundles.slice(start, end)],
        { cwd: root, env: { ...process.env, app } }
      )

      expect(readlinkSync(join(packaged, "Versions", "Current"))).toBe("1.0")
      expect(readlinkSync(join(packaged, "F"))).toBe("Versions/Current/F")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses a release checkout whose HEAD is not the selected release commit", () => {
    const workflow = readReleaseWorkflow()
    const marker = "      - name: Verify checked-out release identity\n"
    const scripts = workflow
      .split(marker)
      .slice(1)
      .map(rest =>
        readWorkflowRunScript(
          marker + rest,
          "Verify checked-out release identity"
        )
      )
    // The build job and the Core image job both check out the tag name.
    expect(scripts).toHaveLength(2)

    const repo = mkdtempSync(join(tmpdir(), "release-head-sha-"))
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
      git("init", "-q")
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "a"
      )
      const eventSha = git("rev-parse", "HEAD")
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "b"
      )
      const movedSha = git("rev-parse", "HEAD")
      mkdirSync(join(repo, "scripts"))
      writeFileSync(
        join(repo, "scripts/verify-release-ref.mjs"),
        'console.log("verify-release-ref ran")\n'
      )

      for (const script of scripts) {
        const run = (githubSha: string) =>
          spawnSync("bash", ["-c", script], {
            cwd: repo,
            encoding: "utf8",
            env: {
              ...process.env,
              GITHUB_SHA: githubSha,
              EXPECTED_SHA: githubSha,
              AUTOMATIC_TAG: "",
              RELEASE_TAG: "v1.2.3",
            },
          })
        const moved = run(eventSha)
        expect(moved.status).toBe(1)
        expect(moved.stdout).toContain(
          `Checked-out commit ${movedSha} is not the selected release commit ${eventSha}`
        )
        expect(moved.stdout).not.toContain("verify-release-ref ran")

        const same = run(movedSha)
        expect(same.status).toBe(0)
        expect(same.stdout).toContain("verify-release-ref ran")
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("attests each published DMG in the publish job only", () => {
    const workflow = readReleaseWorkflow()
    const publishJob = workflow.slice(
      workflow.indexOf("\n  publish:\n"),
      workflow.indexOf("\n  publish-core-image:\n")
    )
    const attest = readWorkflowStep(workflow, "Attest macOS DMG provenance")

    expect(publishJob).toContain(
      "permissions:\n      contents: write\n      # Only for the DMG provenance attestation below.\n      id-token: write\n      attestations: write\n    steps:"
    )
    expect(attest).toMatch(
      /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d/
    )
    expect(attest).toContain(
      "subject-path: release-artifacts/manual-install-macos-*/dmg/DataConnect_*.dmg"
    )
    expect(publishJob.indexOf(attest)).toBeGreaterThan(
      publishJob.indexOf("- name: Download verified release artifacts")
    )
    expect(publishJob.indexOf(attest)).toBeLessThan(
      publishJob.indexOf("- name: Publish complete platform set")
    )
    // No other job may mint OIDC tokens or write attestations.
    expect(workflow.split("id-token: write").length - 1).toBe(1)
    expect(workflow.split("attestations: write").length - 1).toBe(1)
  })

  it("finds exactly one installer in the preserved nsis artifact layout", () => {
    const installStep = readInstallAndLaunchSteps().find(
      ({ name }) => name === "Install and launch (Windows)"
    )?.script
    const root = mkdtempSync(join(tmpdir(), "data-connect-branch-installer-"))
    const installerDirectory = join(root, "installer")
    const nsisDirectory = join(installerDirectory, "nsis")
    const installerName = "DataConnect_0.7.54_x64-setup.exe"

    try {
      mkdirSync(nsisDirectory, { recursive: true })
      writeFileSync(join(nsisDirectory, installerName), "installer")

      expect(readdirSync(installerDirectory)).toEqual(["nsis"])
      expect(readdirSync(nsisDirectory)).toContain(installerName)
      expect(installStep).toContain(
        "$installers = @(Get-ChildItem $env:INSTALLER_DIR -Recurse -File -Filter '*-setup.exe')"
      )
      expect(installStep).toContain("if ($installers.Count -ne 1)")
      expect(installStep).toContain("-FilePath $installers[0].FullName")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("replaces Tauri's x64 DMG without deleting artifacts outside the bundle", () => {
    const workflow = readReleaseWorkflow()
    const cleanupCommand = workflow.match(
      /^\s+(find "\$bundle_root\/dmg" -maxdepth 1 -type f -name '\*\.dmg' -delete)$/m
    )?.[1]
    expect(cleanupCommand).toBeTruthy()

    const root = mkdtempSync(join(tmpdir(), "data-connect-dmg-cleanup-"))
    const bundleRoot = join(root, "target", "bundle")
    const dmgDirectory = join(bundleRoot, "dmg")
    const staleTauriDmg = join(dmgDirectory, "DataConnect_0.7.53_x64.dmg")
    const canonicalDmg = join(dmgDirectory, "DataConnect_0.7.53_x86_64.dmg")
    const outsideDmg = join(root, "keep-me.dmg")

    try {
      mkdirSync(dmgDirectory, { recursive: true })
      writeFileSync(staleTauriDmg, "tauri output")
      writeFileSync(outsideDmg, "outside target")

      execFileSync("bash", ["-c", cleanupCommand!], {
        env: { ...process.env, bundle_root: bundleRoot },
      })
      writeFileSync(canonicalDmg, "canonical output")

      expect(readdirSync(dmgDirectory)).toEqual([basename(canonicalDmg)])
      expect(readFileSync(outsideDmg, "utf8")).toBe("outside target")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps untrusted builds read-only and publishes only a complete release matrix", () => {
    const workflow = readReleaseWorkflow()
    const stagedArtifacts = readWorkflowStep(
      workflow,
      "Stage verified release artifacts"
    )
    const downloadArtifacts = readWorkflowStep(
      workflow,
      "Download verified release artifacts"
    )
    const publishArtifacts = readWorkflowStep(
      workflow,
      "Publish complete platform set"
    )

    expect(workflow).toContain("permissions:\n  contents: read")
    expect(workflow).toContain(
      "publish:\n    if: inputs.publish_tag != '' || github.event_name == 'release'\n    needs: [build, add-a-source]"
    )
    expect(workflow).toContain("permissions:\n      contents: write")
    expect(stagedArtifacts).toContain("if: inputs.publish_tag != '' || github.event_name == 'release'")
    expect(stagedArtifacts).toContain(
      "manual-install-${{ matrix.artifact_key }}"
    )
    expect(downloadArtifacts).toContain("pattern: manual-install-*")
    expect(publishArtifacts).toContain("manual-install-macos-arm64 'dmg/*.dmg'")
    expect(publishArtifacts).toContain("manual-install-macos-x64 'dmg/*.dmg'")
    expect(publishArtifacts).toContain("manual-install-linux-x64 'deb/*.deb'")
    expect(publishArtifacts).toContain(
      "manual-install-linux-x64 'appimage/*.AppImage'"
    )
    expect(publishArtifacts).toContain(
      "manual-install-windows-x64 'nsis/*.exe'"
    )
    expect(publishArtifacts).toContain('${#artifacts[@]}" -ne 5')
    expect(publishArtifacts).toContain(
      'gh release upload "$RELEASE_TAG" "${artifacts[@]}" --clobber'
    )
  })

  it("adds a source with every built installer before anything is published", () => {
    const { jobs } = load(readReleaseWorkflow()) as {
      jobs: Record<
        string,
        {
          needs: string | string[]
          strategy: { matrix: { include: { artifact_key?: string }[] } }
        }
      >
    }
    const workflow = readReleaseWorkflow()
    const built = [...workflow.slice(0, workflow.indexOf("\n  add-a-source:"))
      .matchAll(/"?artifact_key"?: ?"?([a-z0-9-]+)/g)].map(match => match[1])
    const tried = jobs["add-a-source"].strategy.matrix.include.map(
      ({ artifact_key }) => artifact_key
    )
    expect(new Set(tried)).toEqual(new Set(built))
    expect(tried).toHaveLength(4)
    expect(jobs.publish.needs).toContain("add-a-source")
    expect(jobs.passed.needs).toContain("add-a-source")
    const step = readWorkflowStep(workflow, "Add a source and read its record")
    expect(step).toContain("scripts/add-source-acceptance.mjs")
    expect(step).not.toContain("continue-on-error")
    // A second start reads the data of the first one, and can fail by itself.
    const restart = workflow.indexOf("uses: ./.github/actions/restart-app")
    expect(restart).toBeGreaterThan(workflow.indexOf(step))
    expect(
      readWorkflowStep(workflow, "Find the source and its record after the restart")
    ).toContain("--after-restart")
  })

  it("publishes the Core image only from the release workflow", () => {
    const workflow = readReleaseWorkflow()
    const publishCoreImage = workflow.slice(
      workflow.indexOf("  publish-core-image:")
    )
    const coreMetadata = readWorkflowStep(workflow, "Extract Docker metadata")
    const buildCore = readWorkflowStep(
      workflow,
      "Build Core image without pushing"
    )

    expect(workflow).toContain(
      "publish-core-image:\n    needs: changes\n    if: needs.changes.outputs.run == 'true' && (inputs.publish_tag != '' || github.event_name == 'release')\n    runs-on: ubuntu-22.04"
    )
    expect(publishCoreImage).toContain("packages: write")
    expect(publishCoreImage).not.toContain("id-token:")
    expect(publishCoreImage).not.toContain("attestations:")
    expect(publishCoreImage).toContain("ghcr.io/${GITHUB_REPOSITORY,,}/core")
    expect(publishCoreImage).toContain(
      "node scripts/verify-release-ref.mjs --release-tag"
    )
    expect(coreMetadata).toContain("type=semver,pattern={{version}}")
    expect(coreMetadata).toContain("latest=false")
    expect(coreMetadata).not.toContain("value=latest")
    expect(coreMetadata).not.toContain("dispatch-sha-")
    expect(buildCore).toContain("push: false")
    expect(buildCore).toContain("target: core")
    expect(buildCore).toContain("platforms: linux/amd64,linux/arm64")
    expect(buildCore).toContain("PDPP_REFERENCE_REVISION=${{ inputs.build_sha || github.sha }}")
  })

  it("runs clean-install instead of build only on a dispatch that names a release", () => {
    const workflow = readReleaseWorkflow()
    type Trigger = { event: string; releaseTag?: string; publishTag?: string }
    // Evaluates the simple ==, !=, &&, || job gates this workflow uses.
    const runs = (job: string, trigger: Trigger) => {
      const gate = new RegExp(`\\n  ${job}:\\n(?:    #.*\\n)*(?:    needs: .*\\n)?    if: (.*)\\n`)
      const match = workflow.match(gate)
      if (!match) return true
      const expression = match[1]
        .replaceAll("needs.changes.outputs.run == 'true'", "true")
        .replaceAll("github.event_name", "event")
        .replaceAll("inputs.release_tag", "releaseTag")
        .replaceAll("inputs.publish_tag", "publishTag")
        .replaceAll("startsWith(github.ref_name, 'v')", "true")
        .replaceAll("!github.event.release.prerelease", "true")
        .replaceAll("!=", "!==")
        .replaceAll(/([^!=])==/g, "$1===")
      return new Function("event", "releaseTag", "publishTag", `return ${expression}`)(
        trigger.event,
        trigger.event === "workflow_dispatch" ? (trigger.releaseTag ?? "") : "",
        trigger.publishTag ?? ""
      )
    }
    const scenarios: Array<[Trigger, string[]]> = [
      [{ event: "workflow_dispatch", releaseTag: "v2.4.0" }, ["clean-install"]],
      [
        { event: "workflow_dispatch", releaseTag: "" },
        ["build", "add-a-source"],
      ],
      [{ event: "pull_request" }, ["build"]],
      [{ event: "merge_group" }, ["build"]],
      [{ event: "push" }, ["build"]],
      [
        { event: "workflow_run", publishTag: "v1.2.3" },
        [
          "build",
          "add-a-source",
          "publish",
          "publish-core-image",
        ],
      ],
      [
        { event: "release" },
        [
          "build",
          "add-a-source",
          "publish",
          "publish-core-image",
        ],
      ],
    ]
    const jobs = [
      "build",
      "add-a-source",
      "publish",
      "publish-core-image",
      "clean-install",
    ]
    for (const [trigger, expected] of scenarios) {
      expect(
        jobs.filter(job => runs(job, trigger)),
        JSON.stringify(trigger)
      ).toEqual(expected)
    }

    expect(workflow).toContain(
      '      release_tag:\n        description: Existing release tag to clean-install on fresh VMs instead of building (leave empty to build)\n        required: false\n        default: ""'
    )
    const cleanInstall = workflow.slice(
      workflow.indexOf("\n  clean-install:\n")
    )
    expect(cleanInstall).toContain(
      "    permissions:\n      contents: read\n    strategy:"
    )
    for (const platform of ["macos-15", "macos-15-intel", "windows-latest"]) {
      expect(cleanInstall).toContain(`          - platform: ${platform}\n`)
    }
    expect(cleanInstall.match(/          - platform: /g)).toHaveLength(3)
    // It waits only for the changed-paths job, which says run on a dispatch,
    // never for a build.
    const { jobs: releaseJobs } = load(workflow) as {
      jobs: Record<string, { needs?: unknown }>
    }
    expect(releaseJobs["clean-install"].needs).toBe("changes")
    expect(cleanInstall).not.toMatch(/write|gh release upload|docker\//)
    expect(cleanInstall).toContain("if: always()")
    expect(readWorkflowStep(workflow, "Upload evidence")).toContain(
      "if: always()"
    )
    expect(workflow).not.toContain("clean-install-acceptance.yml")
  })

  it("scans every layer of the exact Core image before any GHCR write", () => {
    const workflow = readReleaseWorkflow()
    expect(coreImageScanGaps(workflow)).toEqual([])

    const scanStep = readWorkflowStep(
      workflow,
      "Scan every layer of the built Core image for secret files"
    )
    const withoutScan = workflow.replace(scanStep, "")
    expect(withoutScan).not.toBe(workflow)
    expect(coreImageScanGaps(withoutScan)).toContain(
      "no scan of the built archive"
    )

    const pushFirst = workflow.replace("push: false", "push: true")
    expect(coreImageScanGaps(pushFirst)).toEqual(
      expect.arrayContaining([
        "build step pushes",
        '"push: true" before the scan',
      ])
    )

    const rebuilds = workflow.replace(
      "--preserve-digests oci-archive:/work/core.oci.tar",
      "oci-archive:/work/core.oci.tar"
    )
    expect(coreImageScanGaps(rebuilds)).toContain(
      "push does not copy the scanned archive"
    )
    // Reviewer mutants from the PR #260 review. Each let a dirty or unscanned
    // image reach GHCR while this test still passed.
    const push = readWorkflowStep(workflow, "Push the scanned Core image")
    const r2 = workflow.replace(
      scanStep,
      scanStep.replace(
        "        shell: bash\n",
        "        continue-on-error: true\n        shell: bash\n"
      )
    )
    expect(r2).not.toBe(workflow)
    expect(coreImageScanGaps(r2)).toContain("scan step has continue-on-error")

    const r3 = workflow.replace(
      scanStep,
      scanStep
        .replace("        shell: bash\n", "")
        .replace("          set -euo pipefail\n", "")
    )
    expect(r3).not.toBe(workflow)
    expect(coreImageScanGaps(r3)).toContain(
      "scan step does not use shell: bash"
    )

    const r5 = workflow.replace(
      push,
      push.replace(
        "        id: push-core\n",
        "        id: push-core\n        if: always()\n"
      )
    )
    expect(r5).not.toBe(workflow)
    expect(coreImageScanGaps(r5)).toContain("push step has if: always()")

    const unguarded = workflow.replace(
      push,
      push.replace(DIGEST_GUARD, "false")
    )
    expect(unguarded).not.toBe(workflow)
    expect(coreImageScanGaps(unguarded)).toContain(
      "push does not check the scan digest before skopeo copy"
    )

    const secretArg = workflow.replace(
      "            PDPP_REFERENCE_REVISION=${{ inputs.build_sha || github.sha }}\n          labels: ${{ steps.meta.outputs.labels }}\n          outputs: type=oci,dest=${{ runner.temp }}/core.oci.tar",
      "            PDPP_REFERENCE_REVISION=${{ inputs.build_sha || github.sha }}\n            NPM_TOKEN=${{ secrets.NPM_TOKEN }}\n          labels: ${{ steps.meta.outputs.labels }}\n          outputs: type=oci,dest=${{ runner.temp }}/core.oci.tar"
    )
    expect(secretArg).not.toBe(workflow)
    expect(coreImageScanGaps(secretArg)).toContain(
      "build-args carry a secret into provenance"
    )
  })

  it("gives the manual diagnostic publish the same scan-then-push gate", () => {
    const workflow = readFileSync(dockerImagesWorkflowPath, "utf8")
    expect(dispatchImageScanGaps(workflow)).toEqual([])

    const direct = workflow
      .replace(
        "          outputs: type=oci,dest=${{ runner.temp }}/image.oci.tar,tar=true\n",
        ""
      )
      .replace(
        "          push: false\n          sbom: true\n          tags: ${{ steps.meta.outputs.tags }}\n          target: ${{ matrix.target }}\n\n      - name: Scan",
        "          push: true\n          sbom: true\n          tags: ${{ steps.meta.outputs.tags }}\n          target: ${{ matrix.target }}\n\n      - name: Scan"
      )
    expect(direct).not.toBe(workflow)
    expect(dispatchImageScanGaps(direct)).toEqual(
      expect.arrayContaining([
        "build step pushes",
        '"push: true" before the scan',
      ])
    )

    const always = workflow.replace(
      "        id: push-image\n        if: github.event.inputs.image == 'all' || github.event.inputs.image == matrix.image\n",
      "        id: push-image\n        if: always()\n"
    )
    expect(always).not.toBe(workflow)
    expect(dispatchImageScanGaps(always)).toContain(
      "push step has if: always()"
    )
  })

  describe("scanned-image push script", () => {
    // Runs the real push step with `docker` stubbed. The stub records every
    // call; skopeo runs through `docker run`, so no call means no push.
    function runPush(
      workflowPath: string,
      step: string,
      env: Record<string, string>
    ) {
      const script = readWorkflowRunScript(
        readFileSync(workflowPath, "utf8"),
        step
      )
      const root = mkdtempSync(join(tmpdir(), "data-connect-push-"))
      try {
        const log = join(root, "docker.log")
        const result = spawnSync(
          "bash",
          ["-c", `docker() { echo "$*" >> "${log}"; }\n${script}`],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              RUNNER_TEMP: root,
              GITHUB_OUTPUT: join(root, "out"),
              PDPP_IMAGE: "ghcr.io/pdp-connect/data-connect/core",
              SKOPEO_IMAGE: "skopeo",
              VERSION: "0.7.55",
              ...env,
            },
          }
        )
        let calls = ""
        try {
          calls = readFileSync(log, "utf8")
        } catch {}
        return {
          status: result.status,
          stderr: result.stdout + result.stderr,
          calls,
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }

    for (const [workflowPath, step, extra] of [
      [releaseWorkflowPath, "Push the scanned Core image", {}],
      [
        dockerImagesWorkflowPath,
        "Push the scanned image",
        {
          TAG_REF:
            "ghcr.io/pdp-connect/data-connect/core:dispatch-sha-abc1234\n",
        },
      ],
    ] as const) {
      it(`${step}: refuses to push without a clean scan digest`, () => {
        for (const digest of ["", "sha256:short", `sha256:${"A".repeat(64)}`]) {
          const run = runPush(workflowPath, step, {
            ...extra,
            SCANNED_DIGEST: digest,
          })
          expect(run.status).toBe(1)
          expect(run.stderr).toContain("refusing to push")
          expect(run.calls).toBe("")
        }
        const ok = runPush(workflowPath, step, {
          ...extra,
          SCANNED_DIGEST: `sha256:${"b".repeat(64)}`,
        })
        expect(ok.calls).toContain("copy --all --preserve-digests")
        // The stub registry serves different bytes, so the equality check
        // must fail the step after the copy.
        expect(ok.status).toBe(1)
        expect(ok.stderr).toContain("differs from scanned digest")
      })

      if (workflowPath === dockerImagesWorkflowPath) {
        it("dispatch publish refuses tags outside the dispatch-sha namespace", () => {
          for (const tag of [
            "ghcr.io/pdp-connect/data-connect/core:latest",
            "ghcr.io/pdp-connect/data-connect/core:v1.2.3",
            "ghcr.io/pdp-connect/data-connect/core:sha-abc1234",
          ]) {
            const run = runPush(workflowPath, step, {
              ...extra,
              SCANNED_DIGEST: `sha256:${"b".repeat(64)}`,
              TAG_REF: tag,
            })
            expect(run.status).toBe(1)
            expect(run.stderr).toContain("Expected one")
            expect(run.calls).toBe("")
          }
        })
      }
    }
  })

  describe("skopeo pin", () => {
    // A tag can be rebuilt and the old manifest garbage-collected out from
    // under it (this happened to v1.22.3 on quay.io/skopeo/stable); a bare
    // digest with no readable version is unauditable. Every reference must
    // carry both.
    const SKOPEO_PIN =
      /quay\.io\/skopeo\/stable:[\w.-]+@sha256:[0-9a-f]{64}/g

    function skopeoPins(workflow: string) {
      return [...workflow.matchAll(SKOPEO_PIN)].map(m => m[0])
    }

    it("pins every skopeo image reference to tag@sha256", () => {
      for (const workflow of [readReleaseWorkflow(), readFileSync(dockerImagesWorkflowPath, "utf8")]) {
        const skopeoLines = workflow
          .split("\n")
          .filter(line => line.includes("SKOPEO_IMAGE:"))
        expect(skopeoLines.length).toBeGreaterThan(0)
        for (const line of skopeoLines) {
          expect(line).toMatch(SKOPEO_PIN)
        }
      }
    })

    it("uses the same skopeo pin everywhere it appears", () => {
      const pins = [
        ...skopeoPins(readReleaseWorkflow()),
        ...skopeoPins(readFileSync(dockerImagesWorkflowPath, "utf8")),
      ]
      expect(pins.length).toBeGreaterThan(0)
      expect(new Set(pins).size).toBe(1)
    })

    it("pulls the pinned skopeo image before the Core build, in the release workflow", () => {
      const job = readReleaseWorkflow().slice(
        readReleaseWorkflow().indexOf("  publish-core-image:"),
        readReleaseWorkflow().indexOf("  clean-install:")
      )
      const pullAt = job.indexOf("- name: Pull pinned skopeo image")
      const buildAt = job.indexOf("- name: Build Core image without pushing")
      expect(pullAt).toBeGreaterThan(-1)
      expect(buildAt).toBeGreaterThan(-1)
      expect(pullAt).toBeLessThan(buildAt)
      const pullStep = readWorkflowStep(job, "Pull pinned skopeo image")
      expect(pullStep).toContain("docker pull")
      expect(pullStep).toMatch(SKOPEO_PIN)
    })

    it("pulls the pinned skopeo image before the build, in the manual dispatch workflow", () => {
      const workflow = readFileSync(dockerImagesWorkflowPath, "utf8")
      const job = workflow.slice(workflow.indexOf("\n  publish:\n") + 1)
      const pullAt = job.indexOf("- name: Pull pinned skopeo image")
      const buildAt = job.indexOf("- name: Build image without pushing")
      expect(pullAt).toBeGreaterThan(-1)
      expect(buildAt).toBeGreaterThan(-1)
      expect(pullAt).toBeLessThan(buildAt)
      const pullStep = readWorkflowStep(job, "Pull pinned skopeo image")
      expect(pullStep).toContain("docker pull")
      expect(pullStep).toMatch(SKOPEO_PIN)
    })
  })

  it("publishes only versioned Core tags; no build job moves latest", () => {
    const workflow = readReleaseWorkflow()
    const publishCoreImage = workflow.slice(
      workflow.indexOf("  publish-core-image:"),
      workflow.indexOf("  clean-install:")
    )

    expect(publishCoreImage).not.toContain("concurrency")
    expect(readWorkflowStep(workflow, "Push the scanned Core image")).toContain(
      "id: push-core"
    )
    expect(workflow).not.toMatch(/:latest\b|value=latest|imagetools create/)
    expect(workflow).toContain("latest=false")
    // Job-level only; the workflow-level group queues integration builds.
    expect(workflow).not.toMatch(/^ {4}concurrency:/m)
  })

  describe("core:latest follows GitHub's Latest release", () => {
    const workflow = readFileSync(
      join(dirname(releaseWorkflowPath), "core-latest.yml"),
      "utf8"
    )
    const repository = ACTIONS_EXPRESSION_VALUES["github.repository"]
    const image = `ghcr.io/${repository.toLowerCase()}/core`
    const digest = `sha256:${"b".repeat(64)}`
    const other = `sha256:${"c".repeat(64)}`
    const create = `buildx imagetools create --tag ${image}:latest ${image}@${digest}`
    // A registry of three references: the version tag, that image by digest, and latest.
    // FX_LATEST is the version behind latest; FX_STUCK keeps latest unmoved by a create.
    const stubs = `
gh() { [ "$*" = "api repos/${repository}/releases/latest --jq .tag_name" ] || return 1; printf '%s\\n' "$FX_RELEASE"; }
labels() { printf '{"linux/amd64":{"config":{"Labels":{"org.opencontainers.image.version":"%s"}}},"linux/arm64":{"config":{"Labels":{"org.opencontainers.image.version":"%s"}}}}\\n' "$1" "\${2:-$1}"; }
docker() {
  if [ "$3" = create ]; then
    printf '%s\\n' "$*" >>"$RUNNER_TEMP/creates"
    return
  fi
  case "$4 $6" in
    "${image}:\${FX_RELEASE#v} {{json .Manifest}}")
      [ "$FX_IMAGE" != MISSING ] || { echo "ERROR: $4: not found" >&2; return 1; }
      printf '{"digest":"%s"}\\n' "$FX_DIGEST" ;;
    "${image}@${digest} {{json .Image}}") labels "$FX_IMAGE" ;;
    "${image}:latest {{json .Manifest}}")
      if [ -e "$RUNNER_TEMP/creates" ] && [ -z "$FX_STUCK" ]; then printf '{"digest":"${digest}"}\\n'
      else printf '{"digest":"${other}"}\\n'; fi ;;
    "${image}:latest {{json .Image}}")
      case "$FX_LATEST" in
        MISSING) echo "ERROR: ${image}:latest: not found" >&2; return 1 ;;
        DENIED) echo "ERROR: unexpected status 403 Forbidden" >&2; return 1 ;;
        *) labels "$FX_LATEST" "$FX_LATEST_ARM64" ;;
      esac ;;
    *) echo "unexpected docker $*" >&2; return 1 ;;
  esac
}
`

    function runPromote(release: string, latest: string, extra = {}) {
      const script = readWorkflowRunScript(
        workflow,
        "Point core:latest at the Latest release"
      )
      const root = mkdtempSync(join(tmpdir(), "data-connect-promote-"))
      try {
        const result = spawnSync("bash", ["-c", `${stubs}\n${script}`], {
          encoding: "utf8",
          env: {
            ...process.env,
            REPOSITORY: repository,
            RUNNER_TEMP: root,
            FX_RELEASE: release,
            FX_IMAGE: release.slice(1),
            FX_DIGEST: digest,
            FX_LATEST: latest,
            FX_LATEST_ARM64: "",
            FX_STUCK: "",
            ...extra,
          },
        })
        const creates = join(root, "creates")
        return {
          status: result.status,
          output: result.stdout,
          creates: existsSync(creates)
            ? readFileSync(creates, "utf8").trim().split("\n")
            : [],
        }
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    }

    it("starts only by request, one at a time, with write access to packages alone", () => {
      expect(workflow).toContain("\non:\n  workflow_dispatch:\n\n")
      expect(workflow).toContain(
        "concurrency:\n  group: core-image-latest-promotion\n  cancel-in-progress: false"
      )
      expect(workflow.match(/: write$/gm)).toEqual([": write"])
      expect(workflow).toContain("packages: write")
    })

    it.each([
      ["v1.5.1", "1.5.0"],
      ["v1.6.0", "1.5.9"],
      ["v2.0.0", "1.99.99"],
      ["v1.10.0", "1.9.0"],
      ["v1.5.1", "MISSING"],
      // The same version again: the tag is copied from the same digest.
      ["v1.5.1", "1.5.1"],
    ])("points latest at the published image of %s when it was %s", (release, latest) => {
      expect(runPromote(release, latest)).toMatchObject({
        status: 0,
        creates: [create],
      })
    })

    it.each([
      ["an older Latest release", "v1.5.0", "1.5.1", {}, "already 1.5.1"],
      ["an older minor", "v1.9.0", "1.10.0", {}, "already 1.10.0"],
      ["a prerelease", "v1.6.0-rc.1", "1.5.0", {}, "not a stable"],
      ["no Latest release", "", "1.5.0", {}, "not a stable"],
      ["a missing image", "v1.5.1", "1.5.0", { FX_IMAGE: "MISSING" }, "Cannot read"],
      ["an image of another version", "v1.5.1", "1.5.0", { FX_IMAGE: "1.4.0" }, "says that it is version '1.4.0'"],
      ["a malformed digest", "v1.5.1", "1.5.0", { FX_DIGEST: "sha256:x" }, "Unexpected digest"],
      ["an unreadable latest", "v1.5.1", "DENIED", {}, "Cannot inspect"],
      ["an unlabelled latest", "v1.5.1", "", {}, "Cannot identify"],
      ["a prerelease latest", "v1.5.1", "1.5.0-rc.1", {}, "Cannot identify"],
      ["mixed platform versions", "v1.5.1", "1.5.0", { FX_LATEST_ARM64: "1.4.0" }, "Cannot identify"],
    ])("fails and moves nothing on %s", (_name, release, latest, extra, message) => {
      const run = runPromote(release, latest, extra)
      expect(run.status).not.toBe(0)
      expect(run.output).toContain("::error::")
      expect(run.output).toContain(message)
      expect(run.creates).toEqual([])
    })

    it("fails when latest reads back as another image", () => {
      const run = runPromote("v1.5.1", "1.5.0", { FX_STUCK: "1" })
      expect(run.status).not.toBe(0)
      expect(run.output).toContain(`${image}:latest is ${other} after the change`)
    })
  })

  it("publishes five files from upload-artifact's preserved subdirectories", () => {
    const publishScript = substituteActionsExpressions(
      readWorkflowRunScript(
        readReleaseWorkflow(),
        "Publish complete platform set"
      )
    )
    const root = mkdtempSync(join(tmpdir(), "data-connect-publish-layout-"))
    const expectedAssets = [
      "manual-install-macos-arm64/dmg/DataConnect_0.7.54_arm64.dmg",
      "manual-install-macos-x64/dmg/DataConnect_0.7.54_x86_64.dmg",
      "manual-install-linux-x64/deb/DataConnect_0.7.54_amd64.deb",
      "manual-install-linux-x64/appimage/DataConnect_0.7.54_amd64.AppImage",
      "manual-install-windows-x64/nsis/DataConnect_0.7.54_x64-setup.exe",
    ]

    try {
      for (const asset of expectedAssets) {
        const path = join(root, "release-artifacts", asset)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, "verified artifact")
      }

      const output = execFileSync(
        "bash",
        ["-c", `gh() { printf 'GH_ARG=%s\\n' "$@"; }\n${publishScript}`],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, RELEASE_TAG: "v0.7.54" },
        }
      )
      const uploadArgs = output
        .split("\n")
        .filter(line => line.startsWith("GH_ARG="))
        .map(line => line.slice("GH_ARG=".length))

      expect(uploadArgs.slice(0, 3)).toEqual(["release", "upload", "v0.7.54"])
      expect(uploadArgs.slice(-3)).toEqual([
        "--clobber",
        "--repo",
        ACTIONS_EXPRESSION_VALUES["github.repository"],
      ])
      expect(uploadArgs.slice(3, -3).sort()).toEqual(
        expectedAssets.map(asset => `release-artifacts/${asset}`).sort()
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
