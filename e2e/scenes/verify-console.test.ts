// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { scenes } from "./scenes/index.ts"
import { baselineEntry, captureKey, compareBaseline } from "./verify-console-baseline.ts"
import { missingSceneCaptures, selectViews, verdict } from "./verify-console.ts"

const consoleApp = "apps/console/src/app"
const app = `${consoleApp}/(console)`
const routes = ["/", "/settings", "/settings/password-and-sign-in", "/data-sources/[connector]", "/data-sources/add", "/data-sources/add/[connector]"]

test("a route page selects its views and leaves nested pages out", () => {
  const result = selectViews([`${app}/settings/page.tsx`], routes)
  assert.equal(result.scope, "mapped")
  assert.ok(result.views.length > 0)
  assert.ok(result.views.every(view => view.path === "/settings"))
})

test("a route-local component selects its route and descendants", () => {
  const result = selectViews([`${app}/settings/settings-trail.ts`], routes)
  assert.equal(result.scope, "mapped")
  assert.ok(result.views.some(view => view.path === "/settings"))
  assert.ok(result.views.some(view => view.path === "/settings/password-and-sign-in"))
  assert.ok(result.views.every(view => view.path.startsWith("/settings")))
})

test("dynamic routes match scene parameters and literal example values", () => {
  const detail = selectViews([`${app}/data-sources/[connector]/page.tsx`], routes)
  assert.equal(detail.scope, "mapped")
  assert.ok(detail.views.some(view => view.scene === "row-16-first-sync-503"))
  assert.ok(detail.views.some(view => view.view === "Remove a source and keep saved records"))
  assert.ok(!detail.views.some(view => view.path === "/data-sources/add"))

  const setup = selectViews([`${app}/data-sources/add/[connector]/page.tsx`], routes)
  assert.equal(setup.scope, "mapped")
  assert.ok(setup.views.some(view => view.scene === "add-signin-form"))
  assert.ok(setup.views.some(view => view.scene === "add-key-form"))
  assert.ok(setup.views.every(view => view.path.startsWith("/data-sources/add/")))
})

test("multiple pages select a union without duplicating views", () => {
  const result = selectViews([`${app}/page.tsx`, `${app}/settings/password-and-sign-in/page.tsx`, `${app}/page.tsx`, "README.md"], routes)
  assert.equal(result.scope, "mapped")
  assert.ok(result.views.some(view => view.path === "/"))
  assert.ok(result.views.some(view => view.path === "/settings/password-and-sign-in"))
  assert.ok(result.views.every(view => ["/", "/settings/password-and-sign-in"].includes(view.path)))
  assert.equal(new Set(result.views.map(view => view.number)).size, result.views.length)
})

test("shared and unmapped changes fall back to the full list", () => {
  const all = selectViews([], routes)
  for (const file of [
    `${app}/components/shell.tsx`,
    `${app}/layout.tsx`,
    `${app}/new-page/page.tsx`,
    "apps/console/next.config.mjs",
  ]) {
    assert.deepEqual(selectViews([`${app}/settings/page.tsx`, file], routes), all)
  }
  assert.deepEqual(selectViews([`${app}/settings/page.tsx`], routes, true), all)
})

test("numbered important views refer to pages in the named scenes", () => {
  const { views } = selectViews([], routes)
  assert.deepEqual(views.map(view => view.number), views.map((_, index) => index + 1))
  for (const view of views) {
    if (!view.scene) continue
    const scene = scenes.find(item => item.id === view.scene)
    const path = "scenePath" in view ? view.scenePath : view.path
    assert.ok(scene?.pages.some(page => page.path === path), `#${view.number} ${view.scene} must show ${path}`)
  }
})

test("high and medium findings fail, and low findings pass", () => {
  assert.deepEqual(verdict([], []), { blocking: 0, label: "PASS", exitCode: 0 })
  assert.deepEqual(verdict([{ severity: "low" }], []), { blocking: 0, label: "PASS", exitCode: 0 })
  assert.deepEqual(verdict([{ severity: "medium" }], []), { blocking: 1, label: "FAIL", exitCode: 1 })
  assert.deepEqual(verdict([{ severity: "high" }], []), { blocking: 1, label: "FAIL", exitCode: 1 })
})

test("the checker requires each state at a route, including intentional prolonged loading", () => {
  const scenes = [{
    id: "source-removal",
    pages: [
      { path: "/data-sources/123", expect: "Keep its saved records" },
      { path: "/data-sources/123", expect: "Delete the records and remove" },
    ],
  }, {
    id: "slow-explore",
    pages: [{ path: "/explore", expect: "Loading records.", captureFault: "loading-after-eight-seconds" }],
  }] as const
  const keep = { scene: "source-removal", page: "/data-sources/123", loading: false, expect: { text: "Keep its saved records", found: true } }
  const remove = { ...keep, expect: { text: "Delete the records and remove", found: true } }
  const slow = { scene: "slow-explore", page: "/explore", loading: true, expect: { text: "Loading records.", found: true } }
  assert.deepEqual(missingSceneCaptures(scenes, [keep, remove, slow]), [])
  assert.deepEqual(missingSceneCaptures(scenes, [keep, { ...remove, loading: true }, { ...slow, expect: { ...slow.expect, found: false } }]), [
    'source-removal: missing settled shot for /data-sources/123 showing "Delete the records and remove"',
    'slow-explore: missing prolonged loading shot for /explore showing "Loading records."',
  ])
})

test("a capture failure cannot pass, even with zero mechanical findings", () => {
  assert.deepEqual(verdict([], ["missing loaded shot"]), { blocking: 0, label: "INCOMPLETE", exitCode: 2 })
})

test("known findings pass, new findings fail, and fixed entries can be removed", () => {
  const shot = {
    loading: false,
    page: "/settings",
    scene: "settings-password-desktop",
    size: { h: 844, name: "phone", w: 390 },
    theme: "dark",
  } as const
  const finding = {
    element: "An example row",
    kind: "overflow",
    layer: "mechanical",
    page: shot.page,
    severity: "high",
    title: "Right edge at 866px",
    world: shot.scene,
  }
  const known = { detail: "right edge at 866px, window is 390px", finding, locator: 'main > [data-testid="old-row"]', shot }
  const fixed = { ...known, locator: "main > footer" }
  const elsewhere = { ...known, shot: { ...shot, page: "/settings/password-and-sign-in" } }
  const baseline = [baselineEntry(known), baselineEntry(fixed), baselineEntry(elsewhere)]
  const checked = [captureKey(shot)]

  const clean = compareBaseline(baseline, [known], checked)
  assert.equal(clean.skippedBaseline, 1)
  assert.deepEqual(clean.fixedBaseline, [baselineEntry(fixed)])
  assert.deepEqual(clean.nextBaseline, [baselineEntry(known), baselineEntry(elsewhere)])
  assert.equal(verdict(clean.newFindings, []).exitCode, 0)

  const regression = { ...known, locator: "main > textarea" }
  assert.deepEqual(compareBaseline(baseline, [known, regression], checked).newFindings, [finding])
  assert.equal(verdict(compareBaseline(baseline, [known, regression], checked).newFindings, []).exitCode, 1)
  assert.equal(compareBaseline(baseline, [known, known], checked).newFindings.length, 1)
})

test("a known measurement fails when worse beyond rendering jitter", () => {
  const shot = {
    loading: false,
    page: "/",
    scene: "home-nothing-connected",
    size: { h: 844, name: "phone", w: 390 },
    theme: "dark",
  } as const
  const checked = [captureKey(shot)]
  const seen = (kind: string, detail: string) => ({
    detail,
    finding: { element: "html", kind, layer: "mechanical", page: shot.page, severity: "high", title: detail, world: shot.scene },
    locator: "html",
    shot,
  })
  const overflow = (excess: number) => seen("overflow", `page is ${390 + excess}px wide in a 390px window`)
  const baseline = [baselineEntry(overflow(20))]
  for (const excess of [10, 20, 21]) {
    const result = compareBaseline(baseline, [overflow(excess)], checked)
    assert.equal(verdict(result.newFindings, []).exitCode, 0)
    assert.equal(result.skippedBaseline, 1)
  }
  const worse = compareBaseline(baseline, [overflow(400)], checked)
  assert.equal(verdict(worse.newFindings, []).exitCode, 1)
  assert.deepEqual(worse.nextBaseline, baseline)
  assert.deepEqual(worse.fixedBaseline, [])

  const contrast = (ratio: number) => seen("control-boundary", `border ${ratio.toFixed(2)}:1 against its surroundings (needs 3): "Open"`)
  const boundaryBaseline = [baselineEntry(contrast(2.5))]
  for (const [ratio, exitCode] of [[2.8, 0], [2.5, 0], [2.48, 0], [2.3, 1]]) {
    assert.equal(verdict(compareBaseline(boundaryBaseline, [contrast(ratio)], checked).newFindings, []).exitCode, exitCode)
  }
})
