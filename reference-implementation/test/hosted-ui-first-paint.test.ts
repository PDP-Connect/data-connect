// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOSTED_UI_CSS, renderHostedDocument } from "../server/hosted-ui.ts";

test("hosted approvals preload only the regular, self-hosted, nonblocking font", () => {
  const html = renderHostedDocument({ title: "Review", providerName: "Demo", body: "<h1>Review</h1>", consoleStyle: true });
  const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1];
  assert.ok(head);
  const links = [...head.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="([^"]+)"[^>]*>/g)];
  assert.ok(links.every(([, href]) => href?.startsWith("/__pdpp/")), "first-paint fetches stay on this origin");
  const preloads = links.filter(([tag]) => tag.includes('rel="preload"') && tag.includes('as="font"'));
  assert.equal(preloads.length, 1);
  const [preload, url] = preloads[0] ?? [];
  assert.ok(preload && url);
  assert.match(url, /^\/__pdpp\/fonts\/InterVariable\.[a-f0-9]{16}\.ttf$/);
  assert.match(preload, /crossorigin="anonymous"/);
  const faces = [...HOSTED_UI_CSS.matchAll(/@font-face\s*\{([^}]+)\}/g)];
  assert.ok(faces.length > 0);
  assert.ok(faces.every(([, face = ""]) => /font-display:\s*swap/.test(face)));
  assert.ok(faces.some(([, face = ""]) => face.includes(url)));
  assert.ok(faces.every(([, face = ""]) => !/url\(["\x27]?(?:https?:)?\/\//.test(face)));
});
