// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The grammar stays (GRAMMAR.md). Pages used to size and space themselves, so the look reached a
 * few of them. These checks fail when a page goes back to doing that:
 *
 * - every page is drawn by a page kind (ListPage, ThingPage, TaskPage, CheckPage), or is named
 *   below as exempt (with why) or as not yet moved;
 * - a moved page's own file sets no margin, no font size and no head of its own;
 * - nothing anywhere types a "!" before words or puts an emoji in the page;
 * - what a page reaches does not add margins, font sizes, lists without Row, folds outside the
 *   technical pages, or filled buttons. Where pages still do, the count is written down per page
 *   and may only go down (a ratchet): raise none of them; lower one when you move that page.
 *
 * Mechanical checks of the drawn page (button heights, row heights, the page margin) belong to the
 * scenes tool: see CHECKS-FOR-SCENES in the grammar report.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import postcss from "postcss";
import {
  createSourceFile,
  forEachChild,
  isJsxAttribute,
  isJsxExpression,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isStringLiteral,
  type Node,
  ScriptKind,
  ScriptTarget,
} from "typescript";
import { APP, appFiles, filledButtonScreens, filledButtons, PATTERNS, pageCounts, pages, SRC, sourceFiles, usesPageKind } from "./grammar-source.ts";

/** Pages no kind draws, and why. */
const EXEMPT: Record<string, string> = {
  "(console)/connect/static-secret/[connectorId]/status/[connectionId]/page.tsx": "redirect",
  "(console)/stream-playground/page.tsx": "developer playground for the remote browser surface",
  "(console)/sync-history/[runId]/stream/page.tsx": "live remote browser of a running sync: a full-bleed tool surface",
  "(console)/apps/request/page.tsx": "operator workbench with several forms, not a person's task",
};

/** Pages not moved onto a kind yet. Remove a page from here when it moves; never add one. */
const NOT_YET_MOVED = new Set<string>([
]);

/** The one inline code sample whose size must remain proportional to surrounding prose. */
const FONT_SIZE_EXCEPTIONS: Record<string, string> = {
  "components/ask/answer-markdown.tsx": "Markdown code keeps its relative size within the answer text",
};

/** Named element/style-attribute exceptions. Line, element, class and property names all match. */
const INLINE_STYLE_EXCEPTIONS: Record<string, readonly string[]> = {
	"app/design-system/page.tsx": [
		"44:section||marginBottom",
		"46:div||borderBottom,color,fontFamily,fontSize,fontWeight,letterSpacing,marginBottom,paddingBottom,textTransform",
		"60:div||display,flexDirection,gap",
		"71:span||alignItems,background,border,borderRadius,display,fontWeight,justifyContent",
		"96:div||display,gap",
		'245:div|{theme === "dark" ? "dark" : undefined}|background,color,flex,fontFamily,minWidth,padding',
		"254:div||marginBottom",
		"282:div||alignItems,display,flexWrap,gap",
		"289:div||alignItems,display,flexWrap,gap",
		"298:div||display,flexWrap,gap",
		"363:div||display,gap",
		"378:div||maxWidth",
		"404:div||display,gap",
		"511:ProtocolSurface||padding",
		"516:HumanSurface||padding",
		"529:div||display,flexDirection,minHeight",
		"537:div||alignItems,background,borderBottom,display,justifyContent,padding",
		'546:span|"pdpp-heading"|fontFamily,fontSize,fontWeight',
		'551:span|"pdpp-typed-sm"|color,fontFamily,fontSize',
		"558:div||display,flex",
		"560:div||background,flexShrink,width",
	],
	"app/apple-icon.tsx": [
		"20:div||alignItems,display,height,justifyContent,width",
	],
	"app/(console)/syncs/[runId]/stream/stream-viewer.tsx": [
		'4844:textarea|"absolute h-px w-px overflow-hidden opacity-0"|left,top',
		'5029:canvas|"absolute inset-0 m-auto block max-h-full max-w-full select-none"|height,width',
	],
	"app/(console)/activity/[traceId]/page.tsx": [
		'183:pre|"pdpp-caption mt-1 max-w-[calc(100vw-3rem)] overflow-x-auto font-mono"|background,border,padding',
		'232:ol|"mt-2"|listStyle,padding',
		'402:div|"mb-6"|display,flexWrap,gap',
		'408:a|"pdpp-caption border border-border text-foreground"|alignItems,display,padding',
		'426:a|"pdpp-caption border border-border text-foreground"|alignItems,display,padding',
		'472:div|"pdpp-caption mt-4"|display,justifyContent',
	],
	"app/(console)/activity/technical-page.tsx": [
		'298:ul|"rr-traces-cards sm:hidden"|listStyle,margin,padding',
		'323:li|"border-border border-b"|padding',
		'328:TypedSm|"block truncate text-muted-foreground"|marginTop',
		'331:div|"flex flex-wrap items-center"|gap,marginTop',
		"351:div||borderTop,display,gap,justifyContent,marginTop,paddingTop",
		"406:div||borderBottom,borderTop,padding,textAlign",
		'415:p|"rr-g-text-body text-foreground"|margin',
		'421:p|"rr-g-text-body text-muted-foreground"|margin',
		'447:div|"flex items-start justify-between"|gap',
	],
	"app/(console)/components/connector-summary-page.tsx": [
		'209:nav|"rr-connector-pager"|display,gap,marginTop',
		'239:div|"rr-s-toast"|marginBottom',
		"240:p||margin",
	],
	"components/ask/ask-thread.tsx": [
		'278:MessagePrimitive.Root|"rr-g-text-body mb-5 flex justify-end"|scrollMarginTop',
	],
};
const INLINE_STYLE_EXCEPTION_REASONS: Record<string, string> = {
	"app/design-system/page.tsx": "The design-system page shows illustrative samples.",
	"app/apple-icon.tsx": "Satori requires inline layout styles to render the app icon.",
	"app/(console)/syncs/[runId]/stream/stream-viewer.tsx": "The hidden editor and canvas need fixed positioning and intrinsic sizing.",
	"app/(console)/activity/[traceId]/page.tsx": "Trace tables and pivots retain tokenized inline layout properties.",
	"app/(console)/activity/technical-page.tsx": "Trace cards and pagination retain structural inline geometry.",
	"app/(console)/components/connector-summary-page.tsx": "The shared pager and failure banner retain tokenized layout properties.",
	"components/ask/ask-thread.tsx": "The message scroll target uses a tokenized browser scroll offset.",
};

function staticInlineStyleElements(file: string, source: string): string[] {
	const parsed = createSourceFile(
		file,
		source,
		ScriptTarget.Latest,
		true,
		ScriptKind.TSX,
	);
	const styles: string[] = [];
	const visit = (node: Node) => {
		if (
			isJsxAttribute(node) &&
			node.name.getText(parsed) === "style" &&
			node.initializer &&
			isJsxExpression(node.initializer) &&
			node.initializer.expression &&
			isObjectLiteralExpression(node.initializer.expression)
		) {
			const staticProperties = node.initializer.expression.properties.filter(
				(property) =>
					isPropertyAssignment(property) &&
					(isStringLiteral(property.initializer) ||
						isNumericLiteral(property.initializer)),
			);
			if (staticProperties.length) {
				const element = node.parent.parent;
				const attributes = element.attributes.properties;
				const className = attributes.find(
					(attribute) =>
						isJsxAttribute(attribute) &&
						attribute.name.getText(parsed) === "className",
				);
				const line =
					parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
				const properties = staticProperties
					.map((property) => property.name?.getText(parsed))
					.join(",");
				styles.push(
					`${line}:${element.tagName.getText(parsed)}|${className && isJsxAttribute(className) ? (className.initializer?.getText(parsed) ?? "") : ""}|${properties}`,
				);
			}
		}
		forEachChild(node, visit);
	};
	visit(parsed);
	return styles;
}

const COLOR_UTILITY =
	"(?:text|bg|border|ring|outline|fill|stroke|decoration|divide|accent|caret|placeholder|from|via|to|shadow)";
const PALETTE_COLOR =
	/(?:black|white|red|blue|green|yellow|orange|purple|pink|gray|slate|zinc|neutral|stone|amber|lime|emerald|teal|cyan|sky|indigo|violet|fuchsia|rose)/;

function bracketedHexColors(source: string): string[] {
	return [
		...source.matchAll(
			new RegExp(`\\b${COLOR_UTILITY}-\\[\\s*#[\\da-f]{3,8}\\s*\\]`, "gi"),
		),
	].map((match) => match[0]);
}

function paletteColors(source: string): string[] {
	const utilities = COLOR_UTILITY;
	return [
		...source.matchAll(
			new RegExp(
				`\\b${utilities}-${PALETTE_COLOR.source}(?:-\\d{2,3})?(?:/\\d{1,3})?\\b`,
				"g",
			),
		),
	].map((match) => match[0]);
}

function jsxHexColorValues(source: string): string[] {
	return [
		...source.matchAll(
			/\b(?:stopColor|fill|stroke|color)\s*=\s*(?:["']#[\da-f]{3,8}["']|\{\s*["']#[\da-f]{3,8}["']\s*\})/gi,
		),
	].map((match) => match[0]);
}

// CSS Values 4 length units, plus the container-relative units from CSS Conditional 5.
const CSS_LENGTH_OR_PERCENTAGE =
	/(?<![\w-])[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|px|cm|mm|q|in|pc|pt|r?(?:em|ex|cap|ch|ic|lh)|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))(?![\w-])/i;

const CSS_FONT_SIZE_KEYWORD = /^(?:(?:xx?-)?small|medium|(?:x{1,3}-)?large|smaller|larger|math)$/i;
const CSS_WIDE_VALUE = /^(?:inherit|initial|unset|revert(?:-layer)?)$/i;
const CSS_SIZE_FUNCTION = /^(?:var|calc|clamp|min|max)\s*\(/i;

function cssVariableFallback(value: string): string | undefined {
	const args = /^var\(\s*(--[\w-]+(?:\s*,[\s\S]*)?)\s*\)$/i.exec(value)?.[1];
	// An empty fallback means a plain variable. Undefined means the value is
	// not a single var() call, so the caller should inspect the other tokens.
	return args === undefined ? undefined : postcss.list.comma(args).slice(1).join(", ");
}

function resolveFontTermFallback(term: string): string {
	const fallback = cssVariableFallback(term);
	return fallback === undefined ? term : resolveFontTermFallback(fallback);
}

function isRawFontDimension(term: string): boolean {
	return CSS_LENGTH_OR_PERCENTAGE.test(term) || /^[-+]?0(?:\.0+)?$/.test(term);
}

function shorthandSetsRawFontSize(value: string): boolean {
	const [beforeSlash = "", afterSlash] = postcss.list.split(value, ["/"], false);
	if (afterSlash !== undefined) {
		const size = resolveFontTermFallback(postcss.list.space(beforeSlash).at(-1) ?? "");
		return isRawFontDimension(size) || CSS_FONT_SIZE_KEYWORD.test(size);
	}

	// Font families after the first comma cannot affect the size.
	const [firstFamily = ""] = postcss.list.comma(beforeSlash);
	const terms = postcss.list.space(firstFamily);
	if (terms.length === 1) {
		const fallback = cssVariableFallback(firstFamily);
		if (fallback !== undefined) return shorthandSetsRawFontSize(fallback);
	}
	// A shorthand with a distinct size token must end with a family.
	const sizeTerms = terms.slice(0, -1).map(resolveFontTermFallback).filter((term) => !/^["']/.test(term));
	if (sizeTerms.some(isRawFontDimension)) return true;
	// An unresolved variable or computed size can precede an unquoted font
	// family whose name starts with a size keyword, such as Medium Display.
	const size = sizeTerms.find((term) => !term || CSS_SIZE_FUNCTION.test(term) || CSS_FONT_SIZE_KEYWORD.test(term));
	return size !== undefined && CSS_FONT_SIZE_KEYWORD.test(size);
}

function rawCssFontSizes(source: string): string[] {
	const sizes: string[] = [];
	postcss.parse(source).walkDecls(/^font(?:-size)?$/i, ({ prop, value }) => {
		const size = value.trim();
		if (CSS_WIDE_VALUE.test(size)) return;
		const isRaw = prop.toLowerCase() === "font"
			? shorthandSetsRawFontSize(size)
			: !CSS_SIZE_FUNCTION.test(size) || CSS_LENGTH_OR_PERCENTAGE.test(size);
		if (isRaw) sizes.push(`${prop.toLowerCase()}: ${size}`);
	});
	return sizes;
}

/**
 * What each page and the files it reaches still do for themselves today:
 * [own spacing utilities, own font sizes, lists without Row, folds outside technical pages, filled buttons].
 * The ratchet: a count may go down, never up. A page missing here has a budget of zero for all five.
 */
const BUDGET: Record<string, readonly [number, number, number, number, number]> = {
<<<<<<< HEAD
  // Accepted Privacy proposal: storage and network details are one step away in native disclosures.
  // The second disclosure is HouseholdPrivacy's "What that means" (design-lead decision: the exception sits in the open text, the technical detail one step away).
  "(console)/privacy/page.tsx": [0, 0, 0, 2, 0],
  // The invite page: one "What that means" disclosure (HouseholdPrivacy); its filled buttons are the flow's own steps (Continue, Set a password, the provider and sign-out actions).
  "invite/page.tsx": [0, 0, 0, 1, 10],
=======
  // Accepted Privacy proposal: the technical "what that means" part is one step away in a native disclosure; the rest is plain text.
  "(console)/privacy/page.tsx": [0, 0, 0, 1, 0],
  // One filled button each: the page's own primary (People: Invite someone; How people sign in: Save or Turn on; Invite: the step's continue).
  "(console)/settings/people/page.tsx": [0, 0, 0, 0, 1],
  "(console)/settings/how-people-sign-in/page.tsx": [0, 0, 0, 0, 1],
  "invite/page.tsx": [0, 0, 0, 0, 1],
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
  // First-answer brief B: embeds the existing remote-access component; its inherited counts are recorded here.
  // Chat embeds its own thread, record sheet and model settings (not yet drawn from shapes); the counts are what they hold today.
  "(console)/chat/page.tsx": [94, 35, 0, 5, 0],
  // Two folds, by design: the list of ways ends in "More ways" (three ways stay in view), and a way that is on offers "Use a different way".
  "(console)/connect-an-app/page.tsx": [118, 25, 0, 2, 24],
  // The page now reaches the shared outage component as well as its own timeline panels.
  "(console)/activity/[traceId]/page.tsx": [18, 8, 1, 0, 0],
  "(console)/activity/day/page.tsx": [4, 0, 1, 0, 1],
  "(console)/activity/page.tsx": [1, 0, 0, 0, 1],
  "(console)/activity/technical/page.tsx": [7, 3, 1, 0, 1],
  "(console)/connect/browser-session/[connectorId]/launch/page.tsx": [8, 6, 0, 1, 1],
  "(console)/connect/browser-session/[connectorId]/page.tsx": [19, 10, 0, 1, 1],
  "(console)/connect/manual-upload/[connectorId]/page.tsx": [30, 17, 0, 1, 2],
  "(console)/connect/provider-auth/[connectorId]/page.tsx": [8, 6, 0, 1, 1],
  "(console)/connect/static-secret/[connectorId]/page.tsx": [19, 10, 0, 1, 1],
  "(console)/connect/status/[connectionId]/page.tsx": [10, 6, 0, 1, 2],
  "(console)/connect-an-app/technical/page.tsx": [38, 14, 3, 0, 1],
  "(console)/server-checks/page.tsx": [5, 0, 1, 2, 0],
  "(console)/server-checks/sign-in-apps-for-data-sources/page.tsx": [1, 0, 0, 0, 0],
  "(console)/server-checks/technical/page.tsx": [41, 10, 2, 1, 3],
  "(console)/server-checks/access-for-scripts-and-tools/page.tsx": [1, 0, 0, 0, 4],
  "(console)/server-checks/access-for-scripts-and-tools/technical/page.tsx": [40, 19, 0, 0, 0],
  "(console)/device-exporters/page.tsx": [47, 26, 0, 0, 1],
  "(console)/webhooks/[subscriptionId]/page.tsx": [1, 0, 0, 0, 1],
  "(console)/webhooks/page.tsx": [1, 0, 0, 0, 1],
  "(console)/explore/page.tsx": [2, 0, 0, 2, 0],
  "(console)/apps/[grantId]/page.tsx": [3, 0, 0, 0, 2],
  "(console)/apps/[grantId]/technical/page.tsx": [3, 0, 0, 0, 0],
  // The review is the consent screen in review mode, so this page now reaches that screen's counts
  // (consent/page.tsx below holds the same ones) on top of the facts it keeps in Technical details.
  "(console)/apps/approvals/[approvalId]/page.tsx": [24, 22, 0, 1, 3],
  "(console)/apps/grant-packages/[packageId]/page.tsx": [25, 10, 2, 1, 0],
  "(console)/apps/grant-packages/page.tsx": [5, 3, 1, 0, 0],
  "(console)/apps/page.tsx": [9, 1, 0, 0, 2],
  "(console)/apps/request/page.tsx": [37, 23, 0, 3, 2],
  "(console)/apps/technical/page.tsx": [26, 4, 1, 0, 0],
  "(console)/notifications/page.tsx": [42, 10, 2, 1, 3],
  // Home's filled buttons are in source three times, never drawn together: the first-run setup button, the head's Add a data source, and the Apps section's Connect your assistant (sources and no apps).
  "(console)/page.tsx": [9, 0, 0, 0, 3],
  "(console)/schedules/page.tsx": [34, 12, 0, 1, 1],
  "(console)/search/page.tsx": [10, 11, 1, 0, 0],
<<<<<<< HEAD
  // Two folds: "Where to find it" on the setup form and "Change <service> settings" once it is on. Filled buttons are the one action of each state: Turn on or Save, Continue (the password check) and the turn-off confirmation.
  "(console)/settings/how-people-sign-in/page.tsx": [0, 0, 0, 2, 3],
  "(console)/settings/packages/page.tsx": [3, 0, 0, 0, 0],
  "(console)/settings/page.tsx": [18, 13, 0, 0, 2],
  "(console)/settings/remote-access/page.tsx": [113, 25, 0, 0, 23],
  // Filled buttons here are each form's one submit (change password, add a password, link, unlink, sign out, and the diagnostics pair); the page draws one form at a time.
  "(console)/settings/sign-in/page.tsx": [15, 6, 0, 0, 8],
  "(console)/settings/technical/page.tsx": [113, 25, 0, 0, 23],
  "(console)/sources/[connector]/[stream]/[recordKey]/page.tsx": [0, 0, 0, 2, 0],
  "(console)/sources/[connector]/[stream]/health/page.tsx": [5, 2, 0, 0, 0],
  "(console)/sources/[connector]/[stream]/page.tsx": [38, 15, 3, 0, 0],
  "(console)/sources/[connector]/page.tsx": [177, 160, 2, 12, 14],
  "(console)/sources/[connector]/technical/page.tsx": [177, 160, 2, 12, 14],
  "(console)/sources/add/[connector]/page.tsx": [17, 8, 0, 1, 2],
  "(console)/sources/add/page.tsx": [7, 0, 0, 0, 0],
  "(console)/sources/page.tsx": [2, 0, 0, 0, 2],
  "(console)/sources/technical/history/page.tsx": [19, 0, 1, 0, 2],
  "(console)/stream-playground/page.tsx": [53, 26, 0, 1, 8],
  "(console)/syncs/[runId]/page.tsx": [128, 63, 2, 3, 5],
  "(console)/syncs/[runId]/stream/page.tsx": [55, 29, 0, 1, 9],
  "(console)/syncs/[runId]/technical/page.tsx": [116, 57, 2, 1, 1],
  "(console)/syncs/day/page.tsx": [2, 0, 0, 0, 2],
  "(console)/syncs/page.tsx": [2, 0, 0, 0, 1],
=======
  "(console)/settings/data-source-updates/page.tsx": [3, 0, 0, 0, 0],
  "(console)/settings/page.tsx": [16, 13, 0, 0, 1],
  "(console)/settings/remote-access/page.tsx": [116, 25, 0, 2, 23],
  "(console)/settings/password-and-sign-in/page.tsx": [13, 6, 0, 0, 4],
  "(console)/settings/technical/page.tsx": [116, 25, 0, 2, 23],
  "(console)/data-sources/[connector]/[stream]/[recordKey]/page.tsx": [0, 0, 0, 2, 0],
  "(console)/data-sources/[connector]/[stream]/health/page.tsx": [5, 2, 0, 0, 0],
  "(console)/data-sources/[connector]/[stream]/page.tsx": [37, 15, 3, 0, 0],
  "(console)/data-sources/[connector]/page.tsx": [177, 160, 2, 12, 14],
  "(console)/data-sources/[connector]/technical/page.tsx": [177, 160, 2, 12, 14],
  "(console)/data-sources/add/[connector]/page.tsx": [17, 8, 0, 1, 2],
  "(console)/data-sources/add/page.tsx": [7, 0, 0, 0, 0],
  "(console)/data-sources/page.tsx": [2, 0, 0, 0, 2],
  "(console)/data-sources/technical/history/page.tsx": [19, 0, 1, 0, 2],
  "(console)/stream-playground/page.tsx": [52, 26, 0, 1, 4],
  "(console)/sync-history/[runId]/page.tsx": [128, 63, 2, 3, 5],
  "(console)/sync-history/[runId]/stream/page.tsx": [54, 29, 0, 1, 5],
  "(console)/sync-history/[runId]/technical/page.tsx": [116, 57, 2, 1, 1],
  "(console)/sync-history/day/page.tsx": [2, 0, 0, 0, 2],
  "(console)/sync-history/page.tsx": [2, 0, 0, 0, 1],
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
  // Long kind descriptions expand with a button, leaving only the existing native disclosures.
  "consent/page.tsx": [2, 12, 0, 1, 2],
  "design-system/page.tsx": [0, 1, 1, 0, 7],
};

const KEYS = ["ownSpacing", "ownFontSize", "listWithoutRow", "fold", "filledButtons"] as const;

test("every page is drawn by a page kind, or is named as exempt or not yet moved", () => {
  const unnamed = pages().filter((page) => !usesPageKind(page) && !(page in EXEMPT) && !NOT_YET_MOVED.has(page));
  assert.deepEqual(unnamed, [], "draw these pages with ListPage, ThingPage, TaskPage or CheckPage");
});

test("the not-yet-moved list only shrinks: a page that now uses a kind leaves it", () => {
  const moved = [...NOT_YET_MOVED].filter((page) => usesPageKind(page));
  assert.deepEqual(moved, [], "these pages use a page kind now: remove them from NOT_YET_MOVED");
  const gone = [...NOT_YET_MOVED].filter((page) => !pages().includes(page));
  assert.deepEqual(gone, [], "these pages no longer exist: remove them from NOT_YET_MOVED");
});

/** Moved pages whose own file still holds drawn parts of its own, and why. Shrinks only. */
const PAGE_FILE_NOT_CLEAN: Record<string, string> = {
  "(console)/server-checks/access-for-scripts-and-tools/technical/page.tsx": "a technical page whose file holds its own panels (setup card, flow inspector); not split yet",
  "(console)/connect-an-app/technical/page.tsx": "a technical page whose file holds its own tables of clients and ids; not split yet",
  "(console)/apps/[grantId]/technical/page.tsx": "a technical page whose file holds its own record list; not split yet",
  "(console)/apps/technical/page.tsx": "a technical page whose file holds its own grant table; not split yet",
  "(console)/activity/[traceId]/page.tsx": "a technical page whose file holds its own timeline panels; not split yet",
  "(console)/apps/grant-packages/[packageId]/page.tsx": "a developer page whose file holds its own package panels; not split yet",
  "(console)/apps/grant-packages/page.tsx": "a developer page whose file holds its own package list; not split yet",
  "(console)/search/page.tsx": "the page file holds its own ID search form and result lists; not split yet",
  "(console)/data-sources/[connector]/[stream]/health/page.tsx": "the source mark and unavailable state set their own spacing",
  "(console)/data-sources/[connector]/[stream]/page.tsx": "the page file holds the record list and pager; not split yet",
};

test("a moved page's own file sets no margin, font size or head of its own", () => {
  const offenders: string[] = [];
  for (const page of pages().filter((page) => usesPageKind(page) && !page.startsWith("design-system/") && !(page in PAGE_FILE_NOT_CLEAN) && !(page in EXEMPT))) {
    const source = readFileSync(join(APP, page), "utf8");
    if ((source.match(PATTERNS.ownSpacing) ?? []).length) offenders.push(`${page}: margin, padding or gap utility`);
    if ((source.match(PATTERNS.ownFontSize) ?? []).length) offenders.push(`${page}: font size`);
    if (/<PageHeader\b|<h1\b|\bmax-w-\d|\bmx-auto\b/.test(source)) offenders.push(`${page}: its own head or page width`);
  }
  assert.deepEqual(offenders, []);
  const clean = Object.keys(PAGE_FILE_NOT_CLEAN).filter((page) => {
    const source = readFileSync(join(APP, page), "utf8");
    return !(source.match(PATTERNS.ownSpacing) ?? []).length && !(source.match(PATTERNS.ownFontSize) ?? []).length;
  });
  assert.deepEqual(clean, [], "these page files are clean now: remove them from PAGE_FILE_NOT_CLEAN");
});

test('no text starts with a typed "!" and no page carries an emoji', () => {
  const offenders: string[] = [];
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8");
    if ((source.match(PATTERNS.bang) ?? []).length) offenders.push(`${relative(APP, file)}: "!" before words (use StateMark)`);
    if ((source.match(PATTERNS.emoji) ?? []).length) offenders.push(`${relative(APP, file)}: emoji (use a line icon)`);
  }
  assert.deepEqual(offenders, []);
});

/**
 * The dev scripts draw JSX and CSS outside src. They get the same font-size checks as src (a bracketed
 * text size, a static inline style, a raw CSS font size), with no exceptions: nothing there needs one.
 * Found recursively, so a file in a nested folder is covered.
 */
function scriptFontOffenders(root: string): string[] {
	const offenders: string[] = [];
	for (const name of readdirSync(root, { recursive: true }).map(String)) {
		const path = `scripts/${name.replaceAll("\\", "/")}`;
		if (name.endsWith(".tsx")) {
			const source = readFileSync(join(root, name), "utf8");
			for (const match of source.matchAll(/\btext-\[[^\]]+\]/g))
				offenders.push(`${path}: ${match[0]} (use a shared text role)`);
			for (const style of staticInlineStyleElements(join(root, name), source))
				offenders.push(`${path}: ${style} (static inline style; scripts have no exceptions)`);
		} else if (name.endsWith(".css")) {
			for (const match of rawCssFontSizes(readFileSync(join(root, name), "utf8")))
				offenders.push(`${path}: ${match} (use a shared text role)`);
		}
	}
	return offenders;
}

test("the script scan finds each form of hand-set font size in a nested folder", () => {
	const root = mkdtempSync(join(tmpdir(), "script-font-scan-"));
	try {
		mkdirSync(join(root, "a", "b"), { recursive: true });
		writeFileSync(join(root, "a", "b", "page.tsx"), 'export const A = () => <p className="text-[13px]" style={{ fontSize: "12px" }} />;\n');
		writeFileSync(join(root, "a", "b", "page.css"), ".x { font-size: 13px; font: 700 13px/1.4 sans-serif; }\n");
		writeFileSync(join(root, "clean.tsx"), 'export const B = () => <p className="text-sm" />;\n');
		const found = scriptFontOffenders(root);
		assert.equal(found.length, 4, found.join("\n"));
		assert.ok(found.every((line) => line.startsWith("scripts/a/b/page.")), found.join("\n"));
		assert.ok(found.some((line) => line.includes("text-[13px]")));
		assert.ok(found.some((line) => line.includes("static inline style")));
		assert.ok(found.some((line) => line.includes("font-size: 13px")));
		assert.ok(found.some((line) => line.includes("font: 700 13px/1.4 sans-serif")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("shared styles use text and color tokens; static inline styles have a named exception", () => {
	const offenders: string[] = [];
	const fontExceptionCounts = new Map<string, number>();
	const seenInlineStyleExceptions = new Map<string, string[]>();
	for (const file of sourceFiles()) {
		const path = relative(SRC, file).replaceAll("\\", "/");
		const source = readFileSync(file, "utf8");
		if (file.endsWith(".tsx")) {
			for (const match of source.matchAll(/\btext-\[[^\]]+\]/g)) {
				if (path in FONT_SIZE_EXCEPTIONS && match[0] === "text-[0.9em]") {
					fontExceptionCounts.set(
						path,
						(fontExceptionCounts.get(path) ?? 0) + 1,
					);
				} else {
					offenders.push(`${path}: ${match[0]} (use a shared text role)`);
				}
			}
			for (const match of jsxHexColorValues(source))
				offenders.push(`${path}: ${match} (use a named color token)`);
			for (const match of bracketedHexColors(source))
				offenders.push(`${path}: ${match} (use a named color token)`);
			const expectedInlineStyles = INLINE_STYLE_EXCEPTIONS[path] ?? [];
			const inlineStyles = staticInlineStyleElements(file, source);
			seenInlineStyleExceptions.set(path, inlineStyles);
			for (const style of inlineStyles) {
				if (!expectedInlineStyles.includes(style))
					offenders.push(
						`${path}: ${style} (static inline style without an element-scoped exception; ${INLINE_STYLE_EXCEPTION_REASONS[path] ?? "no exception reason"})`,
					);
			}
		}
		for (const match of paletteColors(source))
			offenders.push(`${path}: ${match} (use a semantic color token)`);
		if (file.endsWith(".css")) {
			const hexColor = /(?:^|[;{])\s*[\w-]+\s*:[^;]*#[\da-f]{3,8}\b/gim;
			for (const match of source.matchAll(hexColor))
				offenders.push(`${path}: ${match[0].trim()} (use a named color token)`);
			for (const match of rawCssFontSizes(source))
				offenders.push(`${path}: ${match} (use a shared text role)`);
		}
	}
	offenders.push(...scriptFontOffenders(join(SRC, "..", "scripts")));
	assert.deepEqual(
		[...fontExceptionCounts],
		[["components/ask/answer-markdown.tsx", 1]],
	);
	assert.deepEqual(
		Object.keys(INLINE_STYLE_EXCEPTION_REASONS).sort(),
		Object.keys(INLINE_STYLE_EXCEPTIONS).sort(),
	);
	for (const [path, expected] of Object.entries(INLINE_STYLE_EXCEPTIONS)) {
		const actual = seenInlineStyleExceptions.get(path) ?? [];
		assert.deepEqual(
			actual,
			expected,
			`${path}: remove stale inline-style exceptions when the named element or attribute changes`,
		);
	}
	assert.deepEqual(offenders, []);
});

test("the no-hand-set-style matchers catch bad values and allow tokens", () => {
	assert.deepEqual(bracketedHexColors('className="ring-[#123456]"'), [
		"ring-[#123456]",
	]);
	assert.deepEqual(bracketedHexColors('className="ring-border"'), []);
	assert.deepEqual(paletteColors('className="outline-red-500"'), [
		"outline-red-500",
	]);
	assert.deepEqual(paletteColors('className="outline-primary"'), []);
	assert.deepEqual(rawCssFontSizes(".bad { font-size: .875rem; }"), [
		"font-size: .875rem",
	]);
	assert.deepEqual(
		rawCssFontSizes(".good { font-size: var(--text-body); }"),
		[],
	);
	assert.deepEqual(rawCssFontSizes(".bad { font-size: clamp(1rem, 2vw, 2rem); }"), [
		"font-size: clamp(1rem, 2vw, 2rem)",
	]);
	assert.deepEqual(rawCssFontSizes(".good { font-size: clamp(var(--text-small), var(--text-body), var(--text-title)); }"), []);
	assert.deepEqual(jsxHexColorValues('<svg fill={"#123456"} />'), [
		'fill={"#123456"}',
	]);
	assert.deepEqual(jsxHexColorValues("<svg fill={computedColor} />"), []);
	assert.equal(staticInlineStyleElements("fixture.tsx", '<div style={{ color: "red" }} />').length, 1);
	assert.deepEqual(staticInlineStyleElements("fixture.tsx", '<div style={{ color: colorToken }} />'), []);
});

test("CSS font shorthand rejects raw sizes and permits inherited or tokenized sizes", () => {
	for (const value of [
		'italic 700 13px/1.4 "Example"',
		"large sans-serif",
		"0 sans-serif",
		"var(--font-body, large sans-serif)",
		"var(--weight, 700) large sans-serif",
		"var(--text-body, large) var(--font-family)",
		"700 clamp(var(--text-small), 2vw, var(--text-body))/1.4 sans-serif",
		'var(--font-body, 700 13px/1.4 "Example")',
	]) {
		assert.deepEqual(rawCssFontSizes(`.bad { font: ${value}; }`), [`font: ${value}`]);
	}
	for (const value of [
		"inherit",
		"var(--font-body)",
		"var(--text-body) Medium Display",
		"calc(var(--text-body)) Medium Display",
		'italic var(--text-body)/24px "Example 13px"',
		'var(--text-body) "Example 13px", sans-serif',
	]) {
		assert.deepEqual(rawCssFontSizes(`.good { font: ${value}; }`), []);
	}
	assert.deepEqual(rawCssFontSizes(".good { --preview-font: 13px Example; }"), []);
});

test("CSS font shorthand ignores lengths after the size in a whole-font fallback", () => {
	assert.deepEqual(rawCssFontSizes('.good { font: var(--font-body, var(--text-body)/24px "Example"); }'), []);
});

test("CSS font shorthand detects a size keyword in a variable fallback", () => {
	assert.deepEqual(rawCssFontSizes(".bad { font: var(--text-body, var(--text-alt, large)) sans-serif; }"), [
		"font: var(--text-body, var(--text-alt, large)) sans-serif",
	]);
});

test("CSS font shorthand reads the last term before the line-height slash", () => {
	assert.deepEqual(rawCssFontSizes(".bad { font: var(--font-weight) large/1.4 sans-serif; }"), [
		"font: var(--font-weight) large/1.4 sans-serif",
	]);
});

test("CSS font shorthand does not read dimensions from a variable font family", () => {
	assert.deepEqual(rawCssFontSizes('.good { font: var(--text-body) var(--font-family, "Example 13px"), serif; }'), []);
});

test("CSS font size checks reject dimensions in fallbacks and computed values", () => {
	for (const value of [
		"var(--text-body, 14px)",
		"var(--text-body, var(--text-small, 90%))",
		"calc(var(--text-body) + 1dvh)",
		"min(var(--text-body), 2cqw)",
		"max(var(--text-body), 1lh)",
	]) {
		assert.deepEqual(rawCssFontSizes(`.bad { font-size: ${value}; }`), [`font-size: ${value}`]);
	}
	assert.deepEqual(rawCssFontSizes(".good { font-size: var(--text-14px, var(--text-body)); }"), []);
});

test("filled buttons are counted as a person sees them at once", () => {
  // An arrow function in a handler does not end the tag: a quiet button after it is quiet.
  assert.equal(filledButtons(`const A = () => <Button onClick={() => go()} tone="outlined">Back</Button>;`), 0);
  assert.equal(filledButtons(`const A = () => <Button onClick={() => go()}>Go</Button>;`), 1);
  assert.equal(filledButtons(`const A = () => <Button tone={quiet ? "outlined" : "filled"}>Go</Button>;`), 1);
  assert.equal(filledButtons(`const A = () => <a className={buttonClass({ tone: "filled" })}>Go</a>;`), 1);
  // Buttons side by side add up.
  assert.equal(filledButtons(`const A = () => <><Button>One</Button><Button>Two</Button></>;`), 2);
  // The branches of a ternary or an if, and the cases of a switch, are different screens.
  assert.equal(filledButtons(`const A = () => ok ? <Button>One</Button> : <Button>Two</Button>;`), 1);
  assert.equal(filledButtons(`function A() { if (ok) { return <Button>One</Button>; } return <Button tone="outlined">Two</Button>; }`), 1);
  assert.equal(
    filledButtons(`function A() { switch (step) { case "a": return <Button>One</Button>; case "b": return <><Button>Two</Button></>; default: return null; } }`),
    1
  );
  // A case that does not end in return, break, throw or continue runs on into the next: both show.
  assert.equal(
    filledButtons(`function A() { switch (step) { case "a": out = <Button>One</Button>; case "b": out = <Button>Two</Button>; break; default: return null; } }`),
    2
  );
  // A path that leaves the switch does not run on: an early return in one case and a return in the next are one button each.
  assert.equal(
    filledButtons(`function A() { switch (step) { case 0: if (flag) return <Button>One</Button>; default: return <Button>Two</Button>; } }`),
    1
  );
  // Only the path that runs on carries over: here the flag path leaves, the other path shows one and runs into the next case.
  assert.equal(
    filledButtons(`function A() { switch (step) { case 0: if (flag) { return <Button>One</Button>; } out = <Button>Two</Button>; default: return <Button>Three</Button>; } }`),
    2
  );
  // An empty case is a label for the next one, and a case that ends in break stays apart from the next.
  assert.equal(filledButtons(`function A() { switch (step) { case "a": case "b": return <Button>One</Button>; default: return <Button>Two</Button>; } }`), 1);
  assert.equal(filledButtons(`function A() { switch (step) { case "a": out = <Button>One</Button>; break; case "b": out = <Button>Two</Button>; break; } }`), 1);
  assert.equal(filledButtons(`function A() { switch (step) { case "a": { if (x) { return <Button>One</Button>; } else { throw new Error(); } } case "b": return <Button>Two</Button>; } }`), 1);
  // A step with two filled buttons shows two, whichever step it is.
  assert.equal(
    filledButtons(`function A() { switch (step) { case "a": return <Button>One</Button>; default: return <><Button>Two</Button><Button>Three</Button></>; } }`),
    2
  );
  // A dialog popup is a screen of its own; the page behind it is another.
  const withDialog = `const A = () => <><Button>Open</Button><IcDialogPopup><Button>Confirm</Button></IcDialogPopup></>;`;
  assert.deepEqual(filledButtonScreens(withDialog), { base: 1, overlays: [1] });
  assert.equal(filledButtons(withDialog), 1);
  assert.equal(filledButtons(`const A = () => <><IcDialogPopup><Button>Confirm</Button><Button>Also</Button></IcDialogPopup></>;`), 2);
  // A component drawn once inside a step counts in that step, not as well as the file's own root.
  const stepComponent = `
    function Done() { return <Button>Done</Button>; }
    export function Flow() { switch (step) { case "a": return <Button>One</Button>; default: return <Done />; } }`;
  assert.equal(filledButtons(stepComponent), 1);
  // A component drawn twice, or outside a step, stays counted once as before.
  assert.equal(filledButtons(`function Done() { return <Button>Done</Button>; } export function Flow() { return <><Done /><Done /></>; }`), 1);
});

test("what each page reaches adds no more margins, font sizes, lists without Row, folds or filled buttons than its budget", () => {
  const over: string[] = [];
  const under: string[] = [];
  for (const page of pages()) {
    const counts = pageCounts(page);
    const budget = BUDGET[page] ?? [0, 0, 0, 0, 0];
    KEYS.forEach((key, index) => {
      const allowed = budget[index] ?? 0;
      if (counts[key] > allowed) over.push(`${page}: ${key} ${counts[key]} > ${allowed}`);
      if (counts[key] < allowed) under.push(`${page}: ${key} ${counts[key]} < ${allowed}`);
    });
  }
  assert.deepEqual(over, [], "a page drew something itself that a shape draws: use the shape");
  assert.deepEqual(under, [], "a page improved: lower its budget to the new count so it cannot slip back");
});

test("a page with no budget has at most one filled button and no fold", () => {
  const offenders = pages()
    .filter((page) => !(page in BUDGET))
    .flatMap((page) => {
      const counts = pageCounts(page);
      return [
        ...(counts.filledButtons > 1 ? [`${page}: ${counts.filledButtons} filled buttons`] : []),
        ...(counts.fold > 0 ? [`${page}: a fold outside Technical details`] : []),
      ];
    });
  assert.deepEqual(offenders, []);
});

/*
 * Tokens in two tiers (grammar-tokens.css): the scale holds raw values, each once; a role names
 * what a value is for and reads only the scale; the shapes (grammar.css) read only roles. So one
 * sheet that sets roles changes the look everywhere, and no shape holds a literal size or colour.
 */
test("the shapes read role tokens only, and roles read the scale only", () => {
  const styles = join(APP, "..", "styles");
  const tokens = readFileSync(join(styles, "grammar-tokens.css"), "utf8");
  const grammar = readFileSync(join(styles, "grammar.css"), "utf8");
  const declarations = [...tokens.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((m) => ({ name: m[1]!, value: m[2]!.trim() }));
  const scale = new Set(declarations.filter((d) => /^--(?:scale|type|wght|measure|round|tracking)-/.test(d.name)).map((d) => d.name));
  const roles = declarations.filter((d) => !scale.has(d.name));
  const offenders: string[] = [];
  for (const d of declarations.filter((d) => scale.has(d.name))) if (/var\(/.test(d.value)) offenders.push(`scale ${d.name} reads another token`);
  for (const d of roles) {
    if (/\d(?:px|rem|em)\b|^\d+$/.test(d.value) && d.name !== "--leading-title") offenders.push(`role ${d.name} holds a raw value: ${d.value}`);
  }
  const body = grammar.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{/g, "{");
  for (const m of body.matchAll(/\b\d+(?:\.\d+)?(?:px|rem|em)\b|#[0-9a-f]{3,8}\b|\boklch\(|\brgba?\(|\bfont-weight:\s*\d/gi)) offenders.push(`grammar.css holds a literal: ${m[0]}`);
  for (const m of body.matchAll(/var\((--(?:scale|type|wght|measure|round|tracking)-[\w-]+)\)/g)) offenders.push(`grammar.css reads the scale directly: ${m[1]}`);
  assert.deepEqual(offenders, []);
});
