// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { defineScanRule, REPO_ROOT } from "../../lib/source-scan.ts";
import { APP, FILLED_BUTTON_REPLACEMENTS, filledButtonScreens, pageFilledButtonScreens } from "../(console)/components/grammar-source.ts";
import {
  createSourceFile, isConditionalExpression, isFunctionDeclaration, isIdentifier, isJsxElement,
  isJsxFragment, isJsxSelfClosingElement, isObjectBindingPattern, isParenthesizedExpression,
  isReturnStatement, ScriptKind, ScriptTarget, SyntaxKind, type Expression, type Node,
} from "typescript";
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

function walkTree(node: Node, visit: (node: Node) => void) {
  visit(node);
  node.forEachChild(child => walkTree(child, visit));
}

function fallbackOrOwnJsx(node: Expression, fallbackName: string): boolean {
  if (isParenthesizedExpression(node)) return fallbackOrOwnJsx(node.expression, fallbackName);
  if (isIdentifier(node)) return node.text === fallbackName;
  if (isConditionalExpression(node)) return fallbackOrOwnJsx(node.whenTrue, fallbackName) && fallbackOrOwnJsx(node.whenFalse, fallbackName);
  if (!(isJsxElement(node) || isJsxSelfClosingElement(node) || isJsxFragment(node))) return false;
  let embedsFallback = false;
  walkTree(node, child => { if (isIdentifier(child) && child.text === fallbackName) embedsFallback = true; });
  return !embedsFallback;
}

test("source: every registered replacement returns either its fallback or its own JSX", () => {
  for (const { file, component, reason } of FILLED_BUTTON_REPLACEMENTS) {
    const ast = createSourceFile(file, readFileSync(join(APP, file), "utf8"), ScriptTarget.Latest, true, ScriptKind.TSX);
    const fn = ast.statements.find(node => isFunctionDeclaration(node) && node.name?.text === component &&
      node.modifiers?.some(mod => mod.kind === SyntaxKind.ExportKeyword));
    assert.ok(fn && isFunctionDeclaration(fn) && fn.body, `${component} must still be exported: ${reason}`);
    const parameter = fn.parameters[0]?.name;
    assert.ok(parameter && isObjectBindingPattern(parameter) && parameter.elements.some(e =>
      isIdentifier(e.name) && e.name.text === "fallback" && !e.propertyName), `${component} receives the fallback prop`);
    let returns = 0;
    walkTree(fn.body, node => {
      if (!isReturnStatement(node)) return;
      returns++;
      assert.ok(node.expression && fallbackOrOwnJsx(node.expression, "fallback"),
        `${component} can no longer be counted as one replacement: ${node.getText(ast)}`);
    });
    assert.ok(returns > 0, `${component} must return a response`);
  }
  const ast = createSourceFile("fixture.tsx", "function Both(){return <>{fallback}<Button /></>}", ScriptTarget.Latest, true, ScriptKind.TSX);
  const fn = ast.statements[0];
  assert.ok(fn && isFunctionDeclaration(fn) && fn.body);
  const result = fn.body.statements[0];
  assert.ok(result && isReturnStatement(result) && result.expression);
  assert.equal(fallbackOrOwnJsx(result.expression, "fallback"), false, "fallback plus an action is not a replacement");
});

test("source: an imported replacement loses only one filled action and no credit if another path reaches it", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "grammar-replacement-"));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  const page = join(fixture, "page.tsx"), branch = join(fixture, "replacement.tsx");
  const extensions = [{ file: relative(APP, branch), component: "Replacement", reason: "One slot." }];
  const pathname = relative(APP, page);
  writeFileSync(branch, 'import { Submit } from "./submit.tsx"; export function Replacement({ fallback }) { return fallback || <Submit />; }');
  writeFileSync(join(fixture, "submit.tsx"), "export function Submit() { return <Button>Submit</Button>; }");
  writeFileSync(join(fixture, "other.tsx"), 'import { Replacement } from "./replacement.tsx"; export function Other() { return <Replacement />; }');
  const viaReplacement = 'import { Replacement as Code } from "./replacement.tsx";';
  const current = (imports: string, jsx: string) =>
    writeFileSync(page, `${viaReplacement} ${imports} export default function Page() { return <>${jsx}</>; }`);
  current("", "<Code fallback={<Button>Ordinary</Button>} />");
  assert.equal(pageFilledButtonScreens(pathname, []).base, 2);
  assert.equal(pageFilledButtonScreens(pathname, extensions).base, 1);
  current('import { Submit } from "./submit.tsx";', "<Code fallback={<Button>Ordinary</Button>} /><Submit />");
  assert.deepEqual(pageFilledButtonScreens(pathname, extensions), pageFilledButtonScreens(pathname, []), "a shared descendant is not discounted");
  current('import { Other } from "./other.tsx";', "<Code fallback={<Button>Ordinary</Button>} /><Other />");
  assert.deepEqual(pageFilledButtonScreens(pathname, extensions), pageFilledButtonScreens(pathname, []), "a second import route keeps the component counted");
  current("", "<Code fallback={<Button>Ordinary</Button>} /><Code fallback={null} />");
  assert.deepEqual(pageFilledButtonScreens(pathname, extensions), pageFilledButtonScreens(pathname, []), "another draw without a fallback is not discounted");
});

test("source: Home and Data sources meet their filled-button budgets without weakening any replacement checks", () => {
  const budgets = [
    ["(console)/page.tsx", 2],
    ["(console)/data-sources/[connector]/page.tsx", 17],
    ["(console)/data-sources/[connector]/technical/page.tsx", 17],
    ["(console)/data-sources/page.tsx", 0],
  ] as const;
  for (const [page, maximum] of budgets) {
    const filled = rule.violations("", relative(REPO_ROOT, join(APP, page))).length;
    assert.ok(filled <= maximum, `${page}: ${filled} excess actions, budget ${maximum}`);
  }
  const replacementPages = budgets.slice(1, 3).map(([page]) => page);
  const allowlists = join(APP, "scan-allowlists", "page-filled-buttons");
  const counts = ({ base, overlays }: ReturnType<typeof pageFilledButtonScreens>) =>
    [base, ...overlays].reduce((sum, buttons) => sum + Math.max(0, buttons - 1), 0);
  const listed = readdirSync(allowlists).filter(name => name.endsWith(".txt")).flatMap(name =>
    readFileSync(join(allowlists, name), "utf8").split("\n").flatMap(line => {
      const match = /^(apps\/console\/src\/app\/.+\/page\.tsx)\s+\d+$/u.exec(line.trim());
      return match ? [match[1]!] : [];
    }));
  assert.ok(listed.length >= budgets.length);
  for (const repoPath of new Set(listed)) {
    const page = relative(APP, join(REPO_ROOT, repoPath));
    const before = counts(pageFilledButtonScreens(page, []));
    const after = counts(pageFilledButtonScreens(page));
    assert.ok(after <= before, `${repoPath}: ${before} to ${after}`);
    if (!replacementPages.some(replacementPage => replacementPage === page)) assert.equal(after, before, `${repoPath} should not change`);
  }
});
