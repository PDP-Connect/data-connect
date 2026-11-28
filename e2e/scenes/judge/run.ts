// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `--run`: hand each unanswered case folder to the model endpoint. The model gets TASK.md and the
 * folder's input files, nothing else, and must answer with the findings JSON; the raw answer is kept
 * beside it (`answer.md`) so a bad parse can be read.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { complete, type Message, type ModelConfig } from "../walk/model.ts"
import { type CaseMeta, inputsHash } from "./cases.ts"

function caseDirs(out: string): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const here = join(dir, entry.name)
      if (existsSync(join(here, "case.json"))) found.push(here)
      else walk(here)
    }
  }
  walk(out)
  return found.sort()
}

/** The JSON object in a model's answer (a fenced block or the whole text). */
export function findingsFrom(text: string): { findings: unknown[]; faultVerdict?: unknown } | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  for (const candidate of [fenced?.[1], text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    if (!candidate) continue
    try {
      const value = JSON.parse(candidate.trim())
      if (value && Array.isArray(value.findings)) return value
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

export async function runCases(out: string, config: ModelConfig, log: (line: string) => void): Promise<{ ran: number; parsed: number; failed: string[] }> {
  let ran = 0
  let parsed = 0
  const failed: string[] = []
  for (const dir of caseDirs(out)) {
    const meta = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as CaseMeta
    if (existsSync(join(dir, "findings.json"))) {
      // An answer for other inputs is stale: judge again.
      const answered = JSON.parse(readFileSync(join(dir, "findings.json"), "utf8")) as { inputs?: string }
      if (!meta.inputs || answered.inputs === meta.inputs) continue
    }
    const pictures = new Set(meta.pictures ?? [])
    const caseText = meta.shown ? JSON.stringify(meta.shown, null, 2) : readFileSync(join(dir, "case.json"), "utf8")
    const inputs = [`### File \`case.json\`\n\n${caseText}`, ...meta.files.filter(name => !pictures.has(name)).map(name => `### File \`${name}\`\n\n${readFileSync(join(dir, name), "utf8")}`)].join("\n\n")
    const content: Message["content"] = pictures.size
      ? [{ text: inputs, type: "text" }, ...[...pictures].map(name => ({ image_url: { url: `data:image/png;base64,${readFileSync(join(dir, name)).toString("base64")}` }, type: "image_url" as const }))]
      : inputs
    const task = readFileSync(join(dir, "TASK.md"), "utf8")
    ran++
    try {
      const answer = await complete(config, [
        { content: `${task}\n\nAnswer with the findings JSON only, in one \`\`\`json block.`, role: "system" },
        { content, role: "user" },
      ])
      writeFileSync(join(dir, "answer.md"), `<!-- answered by ${answer.answeredBy ?? config.model} in ${Math.round(answer.ms / 1000)} s; tokens ${answer.usage.prompt}+${answer.usage.completion} -->\n${answer.text}\n`)
      const findings = findingsFrom(answer.text)
      if (findings) {
        parsed++
        const inputs = meta.inputs ?? inputsHash(Object.fromEntries(meta.files.map(name => [name, readFileSync(join(dir, name))])), task)
        writeFileSync(join(dir, "findings.json"), `${JSON.stringify({ ...findings, inputs }, null, 2)}\n`)
      } else failed.push(`${dir}: the answer had no findings JSON`)
      log(`${meta.id}: ${findings ? `${findings.findings.length} findings` : "unparsed"} (${Math.round(answer.ms / 1000)} s)`)
    } catch (error) {
      failed.push(`${dir}: ${(error as Error).message}`)
      log(`${meta.id}: ${(error as Error).message}`)
    }
  }
  return { failed, parsed, ran }
}
