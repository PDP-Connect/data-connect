// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./dialog.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/example.tsx";

test("source: a hand-built dialog or layered full-screen overlay is flagged", () => {
  for (const [source, reason] of [
    ['<div role="dialog" />', /role=dialog/u],
    ['<div role={"dialog"} />', /role=dialog/u],
    ['<section role="alertdialog" />', /alertdialog/u],
    ['<div role={"alertdialog"} />', /alertdialog/u],
    ["<dialog open />", /native <dialog>/u],
    ["<dialog>Hi</dialog>", /native <dialog>/u],
    ["<aside aria-modal={true} />", /aria-modal/u],
    ['<div className={cn("fixed inset-0", "z-50")} />', /overlay/u],
    ['<div className="inset-0 bg-black/40 fixed" />', /overlay/u],
    ['<div className="fixed inset-0 bg-[#123456]" />', /overlay/u],
    ['import * as Modal from "@radix-ui/react-dialog"', /primitive/u],
    ['export { Root } from "@radix-ui/react-dialog"', /primitive/u],
    ['const Modal = import("@radix-ui/react-dialog")', /primitive/u],
    ['import { Dialog } from "@base-ui/react/dialog"', /primitive/u],
    ['import { AlertDialog } from "@base-ui/react/alert-dialog"', /primitive/u],
    ['import { Dialog } from "@radix-ui/react-alert-dialog"', /primitive/u],
    ['import { Dialog } from "@/components/ui/dialog"', /Tailwind skin/u],
    ['export { Dialog } from "@pdpp/operator-ui/ui/dialog"', /Tailwind skin/u],
  ] as const) {
    assert.match(rule.violations(source, file).join("\n"), reason, source);
  }
});

test("source: shared dialogs, unrelated imports and nonmodal layout are not flagged", () => {
  for (const source of [
    "<IcDialog><IcDialogPopup>Details</IcDialogPopup></IcDialog>",
    'import { IcDialog } from "@pdpp/brand-react"',
    'import { Menu } from "@base-ui/react/menu"',
    'import { Popover } from "@base-ui/react/popover"',
    'import { Dialogue } from "./dialogue.tsx"',
    'import * as Popover from "@radix-ui/react-popover"',
    '<div className="fixed right-0 z-50" />',
    '<div className="absolute inset-0 bg-black/40" />',
    '<div className="fixed inset-0 bg-transparent" />',
    '<div aria-busy="true" className="fixed inset-0 z-50 flex flex-col bg-background" role="status" />',
    '<div className={"fixed inset-0 z-50 bg-scrim"} role={"status"} />',
    '<div className="fixed inset-0 z-50 bg-scrim" role="status">Set your password in the other window.</div>',
    '/* <div role="dialog" className="fixed inset-0 z-50" /> */',
    '<div className={/* fixed inset-0 z-50 */ "relative"} />',
  ]) {
    assert.deepEqual(rule.violations(source, file), [], source);
  }
});
