// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A plain index.html beside the manifest: shots grouped by journey, phone first, with findings. */

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { SceneFailure, ShotRecord } from "./shoot.ts"

const escape = (text: string) => text.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c)

export async function writeGallery(
  out: string,
  records: readonly ShotRecord[],
  journeys: Record<string, { scene: string; step: number | null }[]>,
  failures: readonly SceneFailure[]
) {
  const sizeOrder = (r: ShotRecord) => (r.size.name === "phone" ? 0 : 1)
  const sections = Object.entries(journeys).map(([journey, steps]) => {
    const scenes = steps.map(({ scene, step }) => {
      const shots = records
        .filter(r => r.scene === scene)
        .sort((a, b) => sizeOrder(a) - sizeOrder(b) || a.theme.localeCompare(b.theme) || Number(b.loading) - Number(a.loading))
      const first = shots[0]
      const cards = shots.map(r => {
        const findings = r.checks
          .map(f => `<li class="${f.severity}"><b>${escape(f.rule)}</b> [${escape(f.bar)}] ${escape(f.detail)}</li>`)
          .join("")
        return `<figure><a href="${escape(r.picture)}"><img loading="lazy" src="${escape(r.picture)}" alt="${escape(`${r.title}, ${r.size.name}, ${r.theme}`)}"></a>
<figcaption>${escape(r.url)} · ${r.size.name} · ${r.theme}${r.loading ? " · loading" : ""}${r.fullPicture && r.fullPicture !== r.picture ? ` · <a href="${escape(r.fullPicture)}">whole page (${r.pageHeight}px, fold at ${r.fold}px)</a>` : ""}${r.expect.found ? "" : " · <b>expected text missing</b>"}
<a href="${escape(r.text)}">text</a> <a href="${escape(r.aria)}">aria</a>${findings ? `<ul>${findings}</ul>` : ""}</figcaption></figure>`
      })
      const states = first ? Object.entries(first.states).map(([type, members]) => `${type}: ${members.join(", ")}`).join("; ") : ""
      return `<section><h3>${step ? `${step}. ` : ""}${escape(first?.title ?? scene)}</h3><p class="meta">${escape(scene)}${states ? ` · ${escape(states)}` : ""}${first?.seededBy === "store" ? " · seeded by store write" : ""}</p><div class="row">${cards.join("")}</div></section>`
    })
    return `<h2>${escape(journey)}</h2>${scenes.join("")}`
  })
  const failed = failures.length
    ? `<h2>Failed scenes</h2><ul>${failures.map(f => `<li><b>${escape(f.scene)}</b>: ${escape(f.message)} — ${escape(f.hint)}</li>`).join("")}</ul>`
    : ""
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Scenes</title>
<style>body{font:14px system-ui;margin:24px;color:#111}h2{margin-top:40px;border-bottom:1px solid #ccc}.row{display:flex;gap:16px;overflow-x:auto;align-items:flex-start}
figure{margin:0;flex:0 0 auto;width:260px}figure img{width:260px;border:1px solid #ccc}.meta{color:#555}li.high{color:#a00}li.medium{color:#850}li.low{color:#555}ul{padding-left:16px;margin:4px 0}</style>
<h1>Scenes</h1><p>${records.length} shots, ${records.reduce((n, r) => n + r.checks.length, 0)} findings.</p>${failed}${sections.join("")}</html>\n`
  await writeFile(join(out, "index.html"), html)
}
