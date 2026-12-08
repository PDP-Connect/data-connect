// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import { matchLines, type ScanRule } from "../../lib/source-scan.ts";

// Fixed Tailwind palettes (not semantic utilities like text-warning).
const PALETTE_CLASS = /^(?:bg|text|border(?:-[xytrblsbe])?|ring(?:-offset)?|inset-ring|outline|fill|stroke|divide|accent|caret|placeholder|decoration|from|via|to|shadow|inset-shadow|drop-shadow)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)|black|white)(?=\/|!?$)/;
const RAW_COLOR = /(?<![\w-])(?:#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![\w-])|(?:oklch|rgba?|hsla?)\s*\()/gi;
const EXACT_COLOR = /^(?:#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})|(?:oklch|rgba?|hsla?)\s*\([\s\S]*\))$/i;
const CLASS_NAMES = /^(?:class(?:Name|Names|es)?|.*Class(?:Name|Names|es)?)$/;
const STYLE_NAMES = /^(?:style|color|colour|fill|stroke|stopColor|floodColor|lightingColor|background(?:Color)?|border(?:.*Color)?|outlineColor|boxShadow|textShadow|caretColor|accentColor)$/;
const CLASS_CALLS = new Set(["cn", "clsx", "cva", "twMerge", "classnames", "classNames"]);

function mask(source: string): string {
  return source.replace(/[^\r\n]/g, " ");
}

function colors(value: string): string[] {
  // url(#id) is an element reference, and quoted CSS content is text.
  return [...value.replace(/url\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi, mask).matchAll(RAW_COLOR)]
    .map(([color]) => color);
}

function utilityOf(word: string): string {
  // Strip variants, but not colons inside an arbitrary selector or value.
  let depth = 0;
  let start = 0;
  for (let i = 0; i < word.length; i++) {
    if (word[i] === "[") depth++;
    else if (word[i] === "]") depth--;
    else if (word[i] === ":" && depth === 0) start = i + 1;
  }
  return word.slice(start).replace(/^!/, "");
}

function classColors(value: string): string[] {
  return value.trim().split(/\s+/).flatMap((word) => {
    const utility = utilityOf(word);
    if (PALETTE_CLASS.test(utility)) return [utility];
    const bracket = utility.indexOf("[");
    if (bracket === -1) return [];
    // Tailwind uses underscores as spaces in arbitrary values (including shadows).
    // Keep URL contents intact so a fragment never becomes a colour.
    return colors(utility.slice(bracket + 1).replace(/url\([^)]*\)|_/gi, (part) => part === "_" ? " " : part));
  });
}

function propName(node: ts.Node | undefined): string {
  if (!node) return "";
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  if (ts.isComputedPropertyName(node) && ts.isStringLiteral(node.expression)) {
    return node.expression.text;
  }
  return "";
}

function context(node: ts.Node): "class" | "style" | "ignore" | "literal" {
  for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if (ts.isJsxAttribute(parent)) {
      const name = propName(parent.name);
      return CLASS_NAMES.test(name) ? "class" : STYLE_NAMES.test(name) ? "style" : "ignore";
    }
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
      const name = propName(parent.name);
      if (CLASS_NAMES.test(name)) return "class";
      if (STYLE_NAMES.test(name)) return "style";
      if (/^(?:href|id|selector|classNameSelector|target)$/i.test(name)) return "ignore";
    }
    if (ts.isCallExpression(parent)) {
      const callee = parent.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee)
          ? propName(callee.argumentExpression)
          : propName(callee);
      if (CLASS_CALLS.has(name)) return "class";
      if (/^(?:querySelector(?:All)?|getElementById|closest|matches)$/.test(name)) return "ignore";
    }
  }
  return "literal";
}

function codeViolations(source: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // A quoted property key declares a name, not a paint value.
      if (!ts.isPropertyAssignment(node.parent) || node.parent.name !== node) {
        const text = node.text;
        const where = context(node);
        const matches = where === "class" ? classColors(text)
          : where === "style" ? colors(text)
          : where === "literal" && EXACT_COLOR.test(text.trim()) ? colors(text)
          // A lone palette utility returned or assigned outside a class context.
          : where === "literal" && /^\S+$/.test(text) && PALETTE_CLASS.test(utilityOf(text)) ? [utilityOf(text)] : [];
        const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
        found.push(...matches.map((match) => "line " + line + ": " + match));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return found;
}

function cssViolations(source: string): string[] {
  // Ignore strings and comments without moving source positions. Delimiters
  // within functions or attribute selectors cannot end a declaration or rule.
  const code = source.replace(/\/\*[\s\S]*?\*\/|url\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi, mask);
  const found: string[] = [];
  let start = 0;
  let depth = 0;
  const declaration = (end: number) => {
    const text = code.slice(start, end);
    const property = /^\s*[-\w]+\s*:/.exec(text);
    if (property) {
      const valueStart = start + property[0].length;
      const lineOffset = code.slice(0, valueStart).split("\n").length - 1;
      found.push(...matchLines(code.slice(valueStart, end), RAW_COLOR).map((line) =>
        line.replace(/^line (\d+):/, (_, number) => "line " + (Number(number) + lineOffset) + ":")));
    }
  };
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (depth === 0 && (char === "{" || char === "}" || char === ";")) {
      if (char !== "{") declaration(i);
      // The text before an opening brace is a selector or an at-rule prelude.
      start = i + 1;
    }
  }
  declaration(code.length);
  return found;
}

export const rule: ScanRule = {
  exempt: {
    "apps/console/src/app/(console)/explore/compiled-console-css.harness.ts": "test harness: `#123456` is a sentinel colour the harness looks for in compiled CSS, not painted UI",
    "apps/console/src/styles/grammar-tokens.css": "token file",
    "apps/console/src/styles/ink-carbon.css": "token file: the console's palette values",
  },
  extensions: [".ts", ".tsx", ".css"],
  rule: "vendor-tokens",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/vendor/brand-react/src",
    "reference-implementation/vendor/display/src",
  ],
  violations: (source, file) => file.endsWith(".css") ? cssViolations(source) : codeViolations(source, file),
};
