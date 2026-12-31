// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads the console's page files the way the grammar checks need them (grammar.invariants.test.ts):
 * every `page.tsx`, the `.tsx` files each page reaches through its imports, and counts of the
 * things GRAMMAR.md says a page file must not do for itself. Source-level on purpose: it runs in
 * the unit tests, with no server and no browser.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { withoutComments } from "../../../lib/source-scan.ts";
import {
  createSourceFile,
  isArrowFunction,
  isBinaryExpression,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isConditionalExpression,
  isContinueStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isIfStatement,
  isJsxAttribute,
  isJsxElement,
  isJsxExpression,
  isJsxFragment,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isJsxText,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isStringLiteralLike,
  isSwitchStatement,
  isThrowStatement,
  isVariableStatement,
  type JsxAttribute,
  type JsxChild,
  type JsxOpeningLikeElement,
  type Node,
  ScriptKind,
  ScriptTarget,
  type SourceFile,
  type Statement,
  SyntaxKind,
} from "typescript";

export const SRC = resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
export const APP = join(SRC, "app");
const TEST_FILE = /\.test\./;
const SOURCE_EXTENSION = /\.(?:ts|tsx|css)$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Every page, as its path under `src/app` ("(console)/settings/page.tsx"). */
export function pages(): string[] {
  return walk(APP)
    .filter((path) => path.endsWith("/page.tsx"))
    .map((path) => relative(APP, path))
    .sort();
}

/** The shapes themselves and the shell: they draw the grammar, so they are not page content. */
const NOT_PAGE_CONTENT = /components\/(page-kinds|row|steps|record-row|state-mark|copy-field|recordroom-shell-with-palette|shell|server-unreachable|server-unreachable-view|live-provider|dashboard-palette-provider|command-palette|technical-details-link|server-unreachable-restart-button)\.tsx$/;

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.tsx`, join(base, "index.tsx")]) {
    if (candidate.endsWith(".tsx") && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const IMPORT = /(?:import|export)\s[^"']*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

/** The `.tsx` files a page reaches inside `src`, the page itself first, as absolute paths. */
export function reach(page: string, omit?: { from: string; to: string }): string[] {
  const seen = new Set<string>();
  const stack = [join(APP, page)];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) {
      const next = resolveImport(file, match[1] ?? match[2] ?? "");
      if (next && !NOT_PAGE_CONTENT.test(next) && !(file === omit?.from && next === omit?.to)) stack.push(next);
    }
  }
  return [...seen];
}

/** A technical page (the target of "Technical details") may fold raw answers; nothing else may. */
export function isTechnicalFile(file: string): boolean {
  return /\/technical\//.test(file) || /technical-page\.tsx$/.test(file) || /<TechnicalPage\b/.test(withoutComments(readFileSync(file, "utf8")));
}

/** A Row, or a row the grammar draws with Row inside. */
const ROW_TAGS = new Set(["Row", "RecordRow", "RecordRunRow"]);

function parseTsx(source: string): SourceFile {
  return createSourceFile("source.tsx", source, ScriptTarget.Latest, true, ScriptKind.TSX);
}

function openingTag(node: Node): string | null {
  if (isJsxSelfClosingElement(node) || isJsxOpeningElement(node)) return node.tagName.getText();
  return null;
}

function drawsRow(node: Node): boolean {
  if (ROW_TAGS.has(openingTag(node) ?? "")) return true;
  return node.getChildren().some(drawsRow);
}

// Text and familiar prose markup, not a widget or an interpolated entity.
const PROSE_TAGS = new Set([
  "a", "abbr", "b", "br", "cite", "code", "em", "i", "kbd", "li", "mark", "ol", "p",
  "samp", "small", "span", "strong", "sub", "sup", "time", "ul", "var",
]);

function isLiteralProse(node: Node): boolean {
  if (isJsxText(node)) return true;
  if (isJsxExpression(node)) {
    const { expression } = node;
    return !expression || isStringLiteralLike(expression) || isNumericLiteral(expression);
  }
  if (isJsxFragment(node)) return node.children.every(isLiteralProse);
  if (isJsxSelfClosingElement(node)) return tagName(node) === "br";
  if (!isJsxElement(node) || !PROSE_TAGS.has(tagName(node.openingElement))) return false;
  // A computed identity or destination can mark an entity even if its visible text is literal.
  for (const name of ["id", "key", "href"]) {
    const value = attribute(node.openingElement, name)?.initializer;
    if (value && !isStringLiteralLike(value) && !isLiteralProse(value)) return false;
  }
  return node.children.every(isLiteralProse);
}

/** A structured list item needs a Row; literal prose and a semantic wrapper around Row are fine. */
export function rawListItems(source: string): string[] {
  const parsed = parseTsx(source);
  const found: string[] = [];
  const visit = (node: Node, proseList: boolean): void => {
    if (isJsxElement(node)) {
      const tag = tagName(node.openingElement);
      if (tag === "ol" || tag === "ul") {
        proseList = attribute(node.openingElement, "data-prose") !== undefined;
      }
      if (tag === "li" && !drawsRow(node) && !isLiteralProse(node)) {
        const containsOnlyText = node.children.every((child) => isJsxText(child) ||
          (isJsxExpression(child) && child.expression && isIdentifier(child.expression)));
        if (!(proseList && containsOnlyText)) {
          found.push(`line ${parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1}: <li> without Row`);
        }
      }
    }
    node.forEachChild((child) => visit(child, proseList));
  };
  visit(parsed, false);
  return found;
}

/** Each native `<details>` element (not a comment or a string that says so), as `line N: ...`. */
export function nativeFolds(source: string): string[] {
  const parsed = parseTsx(source);
  const found: string[] = [];
  const visit = (node: Node): void => {
    if (openingTag(node) === "details") found.push(`line ${parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1}: <details>`);
    node.forEachChild(visit);
  };
  visit(parsed);
  return found;
}

const REPO_ROOT = resolve(SRC, "..", "..", "..");

/** Repo-relative, slash-separated path of an absolute path under the repo. */
export function repoPath(absolute: string): string {
  return relative(REPO_ROOT, absolute).split(sep).join("/");
}

/** Every page, repo-relative: what the filled-button rule reads. */
export function pageRepoPaths(): string[] {
  return pages().map((page) => repoPath(join(APP, page)));
}

/** Every file some page reaches, once, repo-relative and sorted: what the file rules read. */
export function reachedRepoPaths(): string[] {
  return [...new Set(pages().flatMap((page) => reach(page).map(repoPath)))].sort();
}

export const PATTERNS = {
  /** A margin, padding, gap or space utility, auto margins included: the page spacing itself. */
  ownSpacing: /\b(?:(?:-?m[trblxy]?|p[trblxy]?|gap(?:-[xy])?|space-[xy])-(?:\d|\[|px\b)|m[trblxy]?-auto\b)/g,
  /** A font size utility or a type-scale class: the page sizing its own type. */
  ownFontSize: /\btext-(?:\[\d+(?:\.\d+)?(?:px|rem)\]|\[length:[^\]]*\]|(?:xs|sm|base|lg|xl|2xl|3xl)\b)|\bpdpp-(?:heading|title|caption|body|display|lede|eyebrow)\b/g,
  /** A list drawn without Row: a divided list, a table, the old DataList, the old source row. A raw list item is `rawListItems`. */
  listWithoutRow: /\bdivide-y\b|<table\b|<Table\b|<DataList\b|\brr-s-row\b/g,
  /** A text node that starts with "!" (a typed warning mark). */
  bang: />\s*!\s|aria-label="Needs attention">!/g,
  /** An emoji in the source: emoji presentation, the U+1Fxxx planes, or the warning sign. */
  emoji: /\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\u26A0/gu,
} as const;

/** Dialog popups: what they hold is a screen of its own, drawn over the page. */
const OVERLAY_TAGS = new Set(["DialogPopup", "IcDialogPopup"]);

type Screens = { base: number; overlays: number[] };

function declaredFunctions(parsed: SourceFile): Map<string, Node> {
  const functions = new Map<string, Node>();
  parsed.forEachChild((node) => {
    if (isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        const init = declaration.initializer;
        if (isIdentifier(declaration.name) && init && (isArrowFunction(init) || isFunctionExpression(init))) {
          functions.set(declaration.name.text, init);
        }
      }
    }
  });
  return functions;
}

const tagName = (element: JsxOpeningLikeElement) => element.tagName.getText();

function attribute(element: JsxOpeningLikeElement, name: string): JsxAttribute | undefined {
  return element.attributes.properties.find((property): property is JsxAttribute => isJsxAttribute(property) && property.name.getText() === name);
}

/** A grammar `Button` with `tone="filled"` or no tone (the default is filled), or a brand `IcButton` with no variant. A tone chosen by an expression that can be "filled" counts as one. */
function isFilledButtonElement(element: JsxOpeningLikeElement): boolean {
  const name = tagName(element);
  if (name === "IcButton") {
    const variant = attribute(element, "variant");
    return !variant || /"(?:default|human)"/.test(variant.getText());
  }
  if (name === "Button" || name === "PendingButton") {
    const tone = attribute(element, "tone");
    return !tone || /"filled"/.test(tone.getText());
  }
  return false;
}

/** `buttonClass({ ..., tone: "filled" })`: a link or native button drawn as a filled button. */
function isFilledButtonClass(node: Node): boolean {
  if (!isCallExpression(node) || node.expression.getText() !== "buttonClass") return false;
  const [options] = node.arguments;
  if (!options || !isObjectLiteralExpression(options)) return false;
  return options.properties.some((property) => isPropertyAssignment(property) && property.name.getText() === "tone" && /"filled"/.test(property.initializer.getText()));
}

/** The state comparison in a JSX branch that renders nothing when its guard is false. */
function guardedState(child: JsxChild) {
  if (!isJsxExpression(child) || !child.expression || !isConditionalExpression(child.expression)) return null;
  const { condition, whenTrue, whenFalse } = child.expression;
  if (whenFalse.kind !== SyntaxKind.NullKeyword) return null;

  let comparison = condition;
  if (isBinaryExpression(condition) && condition.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken) {
    const gate = condition.left;
    if (!isIdentifier(gate) && !(isPrefixUnaryExpression(gate) && gate.operator === SyntaxKind.ExclamationToken && isIdentifier(gate.operand))) return null;
    comparison = condition.right;
  }
  if (!isBinaryExpression(comparison) || !isStringLiteralLike(comparison.right)) return null;
  const { left, operatorToken, right } = comparison;
  if (!isIdentifier(left) && !(isPropertyAccessExpression(left) && isIdentifier(left.expression))) return null;
  if (operatorToken.kind !== SyntaxKind.EqualsEqualsEqualsToken && operatorToken.kind !== SyntaxKind.ExclamationEqualsEqualsToken) return null;

  return { state: JSON.stringify([left.getText(), right.text]), equal: operatorToken.kind === SyntaxKind.EqualsEqualsEqualsToken, branch: whenTrue };
}

/**
 * The filled buttons one file draws, as what a person sees at once. Alternatives are not added up:
 * the branches of a ternary or an `if`, and the cases of a `switch` (one step each), count as the
 * largest one. A dialog popup is its own screen, so it is counted apart from the page behind it
 * (`overlays`), once per popup definition. A component of this file counts on the base screen wherever it is drawn, and not
 * again as a file root. Everything else adds up.
 */
export function filledButtonScreens(source: string): Screens {
  const parsed = createSourceFile("screen.tsx", source, ScriptTarget.Latest, true, ScriptKind.TSX);
  const functions = declaredFunctions(parsed);
  const isComponent = (name: string) => functions.has(name) && /^[A-Z]/.test(name);

  /** One pass over the file. A component in `inline` is counted where it is drawn; the others as file roots. `uses` are the components this file draws. */
  function pass(inline: ReadonlySet<string>) {
    const overlays = new Map<Node, number>();
    const uses = new Set<string>();
    const drawing = new Set<string>();
    /** The component whose definition is being read as a file root: a use of itself is no other use. */
    let current: string | undefined;

    /**
     * What a run of statements shows on the paths that leave it (return, throw, break, continue) and on the
     * paths that run on past its end (`null`: none do).
     */
    function flow(statements: readonly Statement[]): { leaving: number; continuing: number | null } {
      let leaving = 0;
      let continuing: number | null = 0;
      for (const statement of statements) {
        if (continuing === null) break;
        const step = statementFlow(statement);
        leaving = Math.max(leaving, continuing + step.leaving);
        continuing = step.continuing === null ? null : continuing + step.continuing;
      }
      return { continuing, leaving };
    }

    function statementFlow(statement: Statement): { leaving: number; continuing: number | null } {
      if (isReturnStatement(statement) || isThrowStatement(statement) || isBreakStatement(statement) || isContinueStatement(statement)) {
        return { continuing: null, leaving: count(statement) };
      }
      if (isBlock(statement)) return flow(statement.statements);
      if (isIfStatement(statement)) {
        const test = count(statement.expression);
        const then = statementFlow(statement.thenStatement);
        const otherwise = statement.elseStatement ? statementFlow(statement.elseStatement) : { continuing: 0, leaving: 0 };
        const continuings = [then.continuing, otherwise.continuing].filter((value): value is number => value !== null);
        return {
          continuing: continuings.length === 0 ? null : test + Math.max(...continuings),
          leaving: test + Math.max(then.leaving, otherwise.leaving),
        };
      }
      return { continuing: count(statement), leaving: 0 };
    }

    // Sibling guards for opposite sides of the same comparison cannot both show their content.
    function countChildren(children: readonly JsxChild[]): number {
      const alternatives = new Map<string, { equal: number; different: number }>();
      let total = 0;
      for (const child of children) {
        const guard = guardedState(child);
        if (!guard) {
          total += count(child);
          continue;
        }
        const subtotals = alternatives.get(guard.state) ?? { equal: 0, different: 0 };
        subtotals[guard.equal ? "equal" : "different"] += count(guard.branch);
        alternatives.set(guard.state, subtotals);
      }
      for (const { equal, different } of alternatives.values()) total += Math.max(equal, different);
      return total;
    }

    function count(node: Node): number {
      if (isJsxElement(node)) {
        const filled = countChildren(node.children);
        if (OVERLAY_TAGS.has(tagName(node.openingElement))) {
          overlays.set(node, Math.max(overlays.get(node) ?? 0, filled));
          return 0;
        }
        return count(node.openingElement) + filled;
      }
      if (isJsxFragment(node)) return countChildren(node.children);
      if (isConditionalExpression(node)) {
        return count(node.condition) + Math.max(count(node.whenTrue), count(node.whenFalse));
      }
      if (isIfStatement(node)) {
        return count(node.expression) + Math.max(count(node.thenStatement), node.elseStatement ? count(node.elseStatement) : 0);
      }
      if (isSwitchStatement(node)) {
        // A clause that can finish without return, break or throw runs on into the next one, so what it
        // shows there adds to what the next clause shows. Paths that leave the switch (return, throw,
        // break, continue) end the step. Each clause therefore has two maxima: the paths that leave,
        // and the paths that run on; only the second is carried into the next clause.
        let leaving = 0;
        let carried = 0;
        for (const clause of node.caseBlock.clauses) {
          const path = flow(clause.statements);
          leaving = Math.max(leaving, carried + path.leaving);
          carried = path.continuing === null ? 0 : carried + path.continuing;
        }
        return count(node.expression) + Math.max(leaving, carried);
      }
      let own = isFilledButtonClass(node) ? 1 : 0;
      if (isJsxSelfClosingElement(node) || isJsxOpeningElement(node)) {
        if (isFilledButtonElement(node)) own += 1;
        const name = tagName(node);
        if (isComponent(name)) {
          if (name !== current) uses.add(name);
          if (inline.has(name) && !drawing.has(name)) {
            drawing.add(name);
            own += count(functions.get(name) as Node);
            drawing.delete(name);
          }
        }
      }
      let inner = 0;
      node.forEachChild((child) => {
        inner += count(child);
      });
      return own + inner;
    }

    let base = 0;
    parsed.forEachChild((node) => {
      const name = isFunctionDeclaration(node)
        ? node.name?.text
        : isVariableStatement(node)
          ? node.declarationList.declarations.map((declaration) => declaration.name.getText()).find((declared) => functions.has(declared))
          : undefined;
      if (name && inline.has(name)) return;
      current = name;
      base += count(node);
    });
    return { base, overlays: [...overlays.values()], uses };
  }

  // A component that this file draws is counted where it is drawn, once for each time it is drawn
  // (a screen showing `<Done /><Done />` shows two). One never drawn here is a file root, counted once.
  const inline = pass(new Set()).uses;
  const { base, overlays } = pass(inline);
  return { base, overlays };
}

/** Filled buttons shown at once in one file (see `filledButtonScreens`). */
export function filledButtons(source: string): number {
  const { base, overlays } = filledButtonScreens(source);
  return Math.max(base, ...overlays);
}

type FilledButtonReplacement = Readonly<{ file: string; component: string; reason: string }>;
export const FILLED_BUTTON_REPLACEMENTS: readonly FilledButtonReplacement[] = [
  { file: "(console)/connect/static-secret/[connectorId]/connection-file-upload-form.tsx", component: "ConnectionFileUploadForm",
    reason: "A file import uses the task’s action slot in place of the credential form." },
  { file: "(console)/syncs/[runId]/pending-run-code.tsx", component: "PendingRunCode",
    reason: "Shows the run’s code form or the ordinary header action, never both." },
];

function replacementEdge(from: string, to: string, component: string): boolean {
  const source = readFileSync(from, "utf8");
  const imports = [...source.matchAll(IMPORT)].filter(m => resolveImport(from, m[1] ?? m[2] ?? "") === to);
  // Another import from this file, or another imported member, leaves a normal path.
  const onlyNamed = /^import\s*\{\s*(\w+)(?:\s+as\s+(\w+))?\s*,?\s*\}\s*from\s+/u.exec(imports[0]?.[0] ?? "");
  if (imports.length !== 1 || onlyNamed?.[1] !== component) return false;
  const local = onlyNamed[2] ?? component;
  const uses: boolean[] = [];
  function visit(node: Node) {
    if ((isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) && tagName(node) === local) {
      const value = attribute(node, "fallback")?.initializer;
      uses.push(!!value && (!isJsxExpression(value) || (!!value.expression && !/^(?:null|undefined|false)$/u.test(value.expression.getText()))));
    }
    node.forEachChild(visit);
  }
  visit(parseTsx(source));
  return uses.length > 0 && uses.every(Boolean);
}

/** Filled button counts for the base screen and each distinct popup a page can draw. */
export function pageFilledButtonScreens(page: string, replacements = FILLED_BUTTON_REPLACEMENTS): Screens {
  const files = reach(page);
  const screens = new Map(files.map(file => [file, filledButtonScreens(readFileSync(file, "utf8"))]));
  const discounted = new Set<string>();
  let replaced = 0;
  for (const { file, component } of replacements) {
    const to = resolve(APP, file);
    if (!screens.has(to)) continue;
    const from = files.find(candidate => candidate !== to && replacementEdge(candidate, to, component));
    if (!from) continue;
    const normal = new Set(reach(page, { from, to }));
    const exclusive = files.filter(candidate => !normal.has(candidate));
    if (exclusive.some(candidate => discounted.has(candidate))) continue;
    // One action is already counted in the fallback; dialog overlays are independent.
    if (exclusive.some(candidate => (screens.get(candidate)?.base ?? 0) > 0)) {
      replaced++;
      exclusive.forEach(candidate => discounted.add(candidate));
    }
  }
  return { base: [...screens.values()].reduce((sum, item) => sum + item.base, 0) - replaced,
    overlays: [...screens.values()].flatMap(item => item.overlays) };
}

/** Whether the page is drawn by one of the four page kinds. */
export function usesPageKind(page: string): boolean {
  return reach(page).some((file) => /<(?:ListPage|ThingPage|TaskPage|CheckPage|TechnicalPage|DocumentPage)\b/.test(readFileSync(file, "utf8")));
}

/** Every `.tsx` file under `src/app` that is not a test. */
export function appFiles(): string[] {
  return walk(APP).filter((path) => path.endsWith(".tsx") && !/\.test\./.test(path));
}

/** The console's authored TS, TSX and CSS, excluding test and generated files. */
export function sourceFiles(): string[] {
  return walk(SRC).filter((path) => SOURCE_EXTENSION.test(path) && !TEST_FILE.test(path));
}
