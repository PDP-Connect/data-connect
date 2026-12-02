// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { scenes } from "./scenes/index.ts"
import { selectViews, verdict } from "./verify-console.ts"

const consoleApp = "apps/console/src/app"
const app = `${consoleApp}/(console)`
const routes = ["/", "/settings", "/settings/sign-in", "/sources/[connector]", "/sources/add", "/sources/add/[connector]"]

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
  assert.ok(result.views.some(view => view.path === "/settings/sign-in"))
  assert.ok(result.views.every(view => view.path.startsWith("/settings")))
})

test("dynamic routes match scene parameters and literal example values", () => {
  const detail = selectViews([`${app}/sources/[connector]/page.tsx`], routes)
  assert.equal(detail.scope, "mapped")
  assert.ok(detail.views.some(view => view.scene === "row-16-first-sync-503"))
  assert.ok(detail.views.some(view => view.view === "Remove a source and keep saved records"))
  assert.ok(!detail.views.some(view => view.path === "/sources/add"))

  const setup = selectViews([`${app}/sources/add/[connector]/page.tsx`], routes)
  assert.equal(setup.scope, "mapped")
  assert.ok(setup.views.some(view => view.scene === "add-signin-form"))
  assert.ok(setup.views.some(view => view.scene === "add-key-form"))
  assert.ok(setup.views.every(view => view.path.startsWith("/sources/add/")))
})

test("multiple pages select a union without duplicating views", () => {
  const result = selectViews([`${app}/page.tsx`, `${app}/settings/sign-in/page.tsx`, `${app}/page.tsx`, "README.md"], routes)
  assert.equal(result.scope, "mapped")
  assert.ok(result.views.some(view => view.path === "/"))
  assert.ok(result.views.some(view => view.path === "/settings/sign-in"))
  assert.ok(result.views.every(view => ["/", "/settings/sign-in"].includes(view.path)))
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
    assert.ok(scene?.pages.some(page => page.path === view.path), `#${view.number} ${view.scene} must show ${view.path}`)
  }
})

test("high and medium findings fail, and low findings pass", () => {
  assert.deepEqual(verdict([], []), { blocking: 0, label: "PASS", exitCode: 0 })
  assert.deepEqual(verdict([{ severity: "low" }], []), { blocking: 0, label: "PASS", exitCode: 0 })
  assert.deepEqual(verdict([{ severity: "medium" }], []), { blocking: 1, label: "FAIL", exitCode: 1 })
  assert.deepEqual(verdict([{ severity: "high" }], []), { blocking: 1, label: "FAIL", exitCode: 1 })
})

test("a capture failure cannot pass, even with zero mechanical findings", () => {
  assert.deepEqual(verdict([], ["missing loaded shot"]), { blocking: 0, label: "INCOMPLETE", exitCode: 2 })
})
