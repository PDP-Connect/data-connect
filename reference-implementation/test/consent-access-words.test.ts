// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { consentAccessWords } from "../server/routes/as-consent-ui-helpers.ts";
test("consent uses permission expiry, never a data-retention duration, for how long access lasts", () => {
  assert.equal(consentAccessWords("continuous"), "The end date will be shown when you review this request.");
  assert.equal(consentAccessWords("continuous", null), "Until you remove it.");
  assert.equal(consentAccessWords("continuous", "2027-01-02T12:00:00Z"), "Until 2 Jan 2027.");
  assert.equal(consentAccessWords("single_use"), "Once.");
  assert.equal(consentAccessWords("one_time"), "Access duration is not known yet.");
  assert.equal(consentAccessWords(undefined), "Access duration is not known yet.");
});

test("the console review, console picker and server pages use the shared approval words", async () => {
  const { readFileSync } = await import("node:fs");
  const shared = await import("@pdpp/display");
  const renderers = [
    "../server/routes/as-consent-ui-helpers.ts",
    "../../apps/console/src/app/(console)/grants/approvals/[approvalId]/approval-review.tsx",
    "../../apps/console/src/components/consent-screen/consent-screen-client.tsx",
  ];
  const sharedImports = ['approvalLabels', 'approvalDuration', 'approvalCopies', 'unverifiedAppWarning'];
  // The console review hands a pending request to the consent screen, so it shows
  // these words through that screen and must not spell any of them itself.
  const reviewHandsOff = renderers[1];
  for (const renderer of renderers) {
    const source = readFileSync(new URL(renderer, import.meta.url), "utf8");
    if (renderer === reviewHandsOff) {
      assert.match(source, /import \{ ConsentScreen \} from "@\/components\/consent-screen\/consent-screen-client\.tsx";/);
      assert.match(source, /<ConsentScreen\b/);
    } else {
      const imports = source.split('} from "@pdpp/display";')[0]?.split("import {").at(-1) ?? "";
      for (const name of sharedImports) {
        assert.ok(imports.includes(name), `${renderer} imports ${name}`);
      }
    }
    for (const text of [
      shared.approvalLabels.types,
      shared.approvalLabels.duration,
      shared.approvalDurationWords.once,
      shared.approvalDurationWords.ongoing,
      shared.unverifiedAppWarning,
      "may keep what it has read, even after you remove access.",
    ]) {
      assert.ok(!source.includes(`"${text}"`), `${renderer} uses the shared wording for ${text}`);
    }
  }
});
