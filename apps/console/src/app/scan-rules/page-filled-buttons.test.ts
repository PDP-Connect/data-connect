// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { defineScanRule, REPO_ROOT } from "../../lib/source-scan.ts";
import { filledButtonScreens } from "../(console)/components/grammar-source.ts";
import { rule } from "./page-filled-buttons.rule.ts";

defineScanRule(rule);

test("source: page-filled-buttons reads the pages themselves", () => {
  assert.ok(rule.scope.length > 0 && rule.scope.every((path) => path.endsWith("/page.tsx")));
});

test("source: complementary state guards show only one filled action in the live browser popup", () => {
  const source = `
    function Page({ closeConfirmArmed, status }) {
      return <DialogPopup><div>
        {!closeConfirmArmed && status.display !== "trouble" ? <SignInDock /> : null}
        {status.display === "trouble" ? <Retry /> : null}
        <DialogPopup><Button>Send</Button><Button>Copy</Button></DialogPopup>
      </div></DialogPopup>;
    }
    function SignInDock() { return <Button>Continue</Button>; }
    function Retry() { return <Button>Try again</Button>; }
  `;
  assert.deepEqual(filledButtonScreens(source), { base: 0, overlays: [2, 1] });
  const overlapping = source.replace('status.display !== "trouble"', 'status.display === "trouble"');
  assert.deepEqual(filledButtonScreens(overlapping), { base: 0, overlays: [2, 2] });
});

test("source: a smaller popup can add a violation; a reused definition is counted once", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "grammar-filled-"));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  const page = join(fixture, "page.tsx");
  const count = (smallExtra: string) => {
    const source = `
      export default function Page() {
        return <><Button /><Button /><Button /><LargePopup /><SmallPopup /><SmallPopup /></>;
      }
      function LargePopup() {
        return <DialogPopup><Button /><Button /><Button /><Button /></DialogPopup>;
      }
      function SmallPopup() {
        return <DialogPopup><Button />${smallExtra}</DialogPopup>;
      }
    `;
    writeFileSync(page, source);
    return rule.violations(source, relative(REPO_ROOT, page)).length;
  };
  const before = count("");
  assert.equal(count("<Button />") - before, 1, "only the smaller popup adds one excess button");
  assert.equal(before, 5, "two on the page plus three in the larger popup");
});
