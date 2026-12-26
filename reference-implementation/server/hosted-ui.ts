// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Hosted-UI layer for the reference server.
 *
 * Small, boring, server-rendered UI helpers shared by every hosted HTML
 * page (`/consent`, `/device`, consent/device result pages, `/owner/login`).
 * These pages are reference-only surfaces, not PDPP protocol surfaces.
 *
 * Design intent:
 *   - reuse the PDPP brand language (tokens, typography classes, semantic
 *     surfaces) from `packages/pdpp-brand/` (`components.css` for surfaces)
 *   - no framework, no hydration — plain strings and one stylesheet
 *   - do not fork the design system for hosted pages; keep the hosted-ui
 *     layer minimal and clearly prefixed (`hosted-ui-*`)
 *
 * Shared stylesheet is served by the AS app at `/__pdpp/hosted-ui.css`
 * (see `HOSTED_UI_CSS_PATH` and `HOSTED_UI_CSS`).
 */

import { readFileSync } from "node:fs";
import { NEW_PASSWORD_HINT, NEW_PASSWORD_MIN_LENGTH } from "@pdpp/display/new-password";
import { HOSTED_UI_FONTS, HOSTED_UI_FONT_CSS } from "./hosted-ui-fonts.ts";

import { DATACONNECT_PRODUCT_IDENTITY } from "../vendor/brand-react/src/product-identity.ts";
import { NAV_BRAND_MARK } from "../vendor/brand-react/src/approval-marks.ts";

export const HOSTED_UI_CSS_PATH = "/__pdpp/hosted-ui.css";
export const HOSTED_UI_BRAND_MARKER = "data-pdpp-hosted-ui";
export const HOSTED_UI_THEME_COOKIE_NAME = "pdpp-theme";

type HostedThemeChoice = "light" | "dark" | "system";

interface HostedDocumentArgs {
  body: string;
  consoleStyle?: boolean;
  approval?: boolean | "decision";
  providerName: unknown;
  themeChoice?: unknown;
  title: unknown;
}

interface PageIntroArgs {
  eyebrow?: unknown;
  lede?: unknown;
  title?: unknown;
}
interface SurfaceArgs {
  ariaLabel?: unknown;
  children?: string;
  surface?: unknown;
}
type KeyValueItem = { label: unknown; value?: unknown; html?: string } | null | undefined;
interface ActionField {
  name: unknown;
  value?: unknown;
}
interface Action {
  action?: unknown;
  hidden?: ActionField[];
  href?: unknown;
  label: unknown;
  method?: unknown;
  variant?: unknown;
}
interface ResultStateArgs {
  body?: unknown;
  footnote?: unknown;
  glyph?: unknown;
  title?: unknown;
  tone?: "success" | "neutral" | "danger";
}
interface EmptyStateField {
  autocomplete?: unknown;
  autofocus?: boolean;
  label: unknown;
  name: unknown;
  type?: unknown;
  value?: unknown;
}
interface EmptyStateForm {
  action?: unknown;
  fields?: EmptyStateField[];
  hidden?: ActionField[];
  method?: unknown;
  submitLabel?: unknown;
}
interface EmptyStateArgs {
  body?: unknown;
  form?: EmptyStateForm;
  title?: unknown;
}

function isRenderableKeyValueItem(item: KeyValueItem): item is Exclude<KeyValueItem, null | undefined> {
  if (!item) {
    return false;
  }
  return Boolean(item.html) || (item.value !== null && item.value !== undefined && item.value !== "");
}

export function escapeHtml(input: unknown): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── PDPP mark (server-side SVG) ─────────────────────────────────────────────
// Geometry and colors mirror packages/operator-ui/src/components/pdpp-logo.tsx
// (the canonical light/dark-aware mark) and apps/console/public/brand/
// pdpp-mark.svg / pdpp-mark-dark.svg so the reference pages carry the exact
// same mark as the console. Keep all six constants in sync with that file.
const HUMAN = "oklch(0.52 0.11 45)";
const PROTOCOL = "oklch(0.58 0.18 253)";
const COUNTER_LIGHT = "oklch(0.985 0.005 85)";
const HUMAN_NIGHT = "oklch(0.72 0.12 45)";
const PROTOCOL_NIGHT = "oklch(0.74 0.16 253)";
const COUNTER_NIGHT = "oklch(0.16 0.01 60)";

export function renderPdppMark({ size = 28, title = "PDPP", surface = "light" }: { size?: number; title?: string; surface?: "light" | "dark" } = {}) {
  const safeTitle = escapeHtml(title);
  const labelAttr = title ? `role="img" aria-label="${safeTitle}"` : 'role="presentation" aria-hidden="true"';
  const warm = surface === "dark" ? HUMAN_NIGHT : HUMAN;
  const cool = surface === "dark" ? PROTOCOL_NIGHT : PROTOCOL;
  const counter = surface === "dark" ? COUNTER_NIGHT : COUNTER_LIGHT;
  return (
    `<svg class="hosted-ui-mark" viewBox="0 0 200 200" width="${size}" height="${size}" ${labelAttr}>` +
    `<path d="M 40 30 L 40 170 L 60 170 L 60 116 L 100 116 Q 105 116 105 110 L 105 30 Z" fill="${warm}"/>` +
    `<path d="M 105 30 L 105 110 Q 105 116 100 116 L 60 116 L 60 170 L 80 170 L 80 136 L 125 136 Q 155 136 155 103 Q 155 30 105 30 Z" fill="${cool}"/>` +
    `<circle cx="105" cy="73" r="18" fill="${counter}"/>` +
    "</svg>"
  );
}

/** The monochrome mark used by the shared navigation header. */
export function renderDataConnectMark({ size = NAV_BRAND_MARK.width, title = DATACONNECT_PRODUCT_IDENTITY.name }: { size?: number; title?: string } = {}) {
  const safeTitle = escapeHtml(title);
  const labelAttr = title ? `role="img" aria-label="${safeTitle}"` : 'role="presentation" aria-hidden="true"';
  const height = size * NAV_BRAND_MARK.height / NAV_BRAND_MARK.width;
  const paths = NAV_BRAND_MARK.paths.map(path => `<path d="${path}" fill="currentColor"/>`).join("");
  return `<svg class="hosted-ui-mark" viewBox="${NAV_BRAND_MARK.viewBox}" width="${size}" height="${height}" ${labelAttr}>${paths}</svg>`;
}

// ─── Shared CSS ──────────────────────────────────────────────────────────────
// Minimal PDPP subset derived from packages/pdpp-brand/styles/base.css plus a tiny
// hosted-ui layer. No fontsource imports — these pages fall back to system UI
// until font weights load from the website. Reference-only by design.

// Values below mirror apps/console/src/styles/ink-carbon.css (:root and
// [data-theme="dark"]) so a hosted page and the console render the same
// palette, radii, and font stack. Font stack has no web-font fetch — the
// hosted UI is a security-sensitive first-party surface and does not load
// third-party font CDNs; it falls back to the closest installed system
// faces until (if ever) fonts are self-hosted.
// Font delivery now supersedes the historical system-only notes above: the
// allowlisted hosted asset adapter serves the shared packaged Inter files.
const motionTokens = readFileSync(new URL("../vendor/brand/styles/tokens/motion.css", import.meta.url), "utf8");
const approvalPageRules = readFileSync(new URL("../vendor/brand/styles/approval-page.css", import.meta.url), "utf8");
const connectorIconStyles = readFileSync(new URL("../vendor/brand-react/src/connector-icon.css", import.meta.url), "utf8");
const approvalTypeTokens = readFileSync(new URL("../vendor/brand/styles/tokens/approval-type.css", import.meta.url), "utf8");
const interactionRules = readFileSync(new URL("../vendor/brand/styles/interaction.css", import.meta.url), "utf8");
// The console's tokens, generated by scripts/generate-hosted-ui-tokens.ts; never hand-set colours here.
const consoleTokens = readFileSync(new URL("./hosted-ui-tokens.generated.css", import.meta.url), "utf8");

export const HOSTED_UI_CSS = `${HOSTED_UI_FONT_CSS}
${HOSTED_UI_FONT_CSS.replaceAll('"Inter Variable"', "brandSans")}
${approvalTypeTokens}
${consoleTokens}
${connectorIconStyles}
:root {
  /* Named faces only where they resolve without a fetch. The stack used to
   * lead with "Inter" and "JetBrains Mono" while importing neither, so every
   * hosted page rendered in system UI under a stylesheet that claimed
   * otherwise. This surface deliberately loads no third-party font CDN — it
   * is a security-sensitive first-party auth surface — so the honest stack is
   * the system one, which on the platforms the console targets resolves to
   * very nearly the same shapes. */
  --font-sans: var(--approval-font-family);
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;

  /* Colours, corners and sizes come from the console's token files through
   hosted-ui-tokens.generated.css (prepended above); no palette is set here. */
}

*, *::before, *::after { box-sizing: border-box; }

html {
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
}

a { color: inherit; }
code, pre, kbd, samp { font-family: var(--font-mono); }

/* ─── PDPP type scale (subset) ──────────────────────────────────────── */
.pdpp-display {
  font-size: 2.5rem; font-weight: 600; line-height: 1.08; letter-spacing: -0.025em;
}
.pdpp-heading {
  font-size: 1.25rem; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em;
}
.pdpp-title {
  font-size: 0.875rem; font-weight: 600; line-height: 1.4;
}
.pdpp-body-lg {
  font-size: 1.0625rem; font-weight: 400; line-height: 1.6;
}
.pdpp-body {
  font-size: 0.9375rem; font-weight: 400; line-height: 1.6;
}
.pdpp-label {
  font-size: 0.75rem; font-weight: 500; line-height: 1.4;
}
.pdpp-caption {
  font-size: 0.75rem; font-weight: 400; line-height: 1.5;
  color: var(--muted-foreground);
}
.pdpp-eyebrow {
  font-family: var(--font-mono);
  font-size: 0.72rem;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--muted-foreground);
}

/* ─── Semantic surfaces (mirrors Ink Carbon's [data-surface] in
   apps/console/src/app/globals.css — square paper, left-rule accent,
   no shadow, no rounding) ──────────────────────────────────────── */
[data-surface="human"] {
  border: 1px solid var(--border);
  border-left: 2px solid var(--human);
  background-color: var(--card);
  border-radius: var(--radius);
}

[data-surface="protocol"] {
  border: 1px solid var(--border);
  border-left: 2px solid var(--primary);
  background-color: var(--card);
  border-radius: var(--radius);
}

/* ─── Authorship classes (three-class trust model) ──────────────────────
 * Each consent block names its provenance with a data-authorship attribute so
 * the three classes — protocol facts, manifest-authored descriptions, and
 * client-authored claims — stay visually and semantically distinct. The dashed
 * left rule on client blocks is the non-color affordance for claimed, not
 * enforced. */
.hosted-ui-authorship {
  padding-left: 0.75rem;
  border-left: 2px solid var(--border);
}
.hosted-ui-authorship + .hosted-ui-authorship { margin-top: 0.875rem; }
.hosted-ui-authorship-eyebrow { display: block; margin-bottom: 0.375rem; }
.hosted-ui-authorship[data-authorship="protocol"] { border-left-color: var(--primary); }
.hosted-ui-authorship[data-authorship="manifest"] { border-left-color: var(--human); }
.hosted-ui-authorship:is([data-authorship="client"], [data-authorship="policy"]) {
  border-left-style: dashed;
  border-left-color: var(--muted-foreground);
}
.hosted-ui-authorship:is([data-authorship="client"], [data-authorship="policy"]) .hosted-ui-authorship-eyebrow {
  color: var(--muted-foreground);
}
.hosted-ui-client-claim + .hosted-ui-client-claim { margin-top: 0.5rem; }
.hosted-ui-client-claim-disclaimer {
  margin-top: 0.5rem;
  font-style: italic;
  font-size: 0.75rem;
  color: var(--muted-foreground);
}

/* ─── Client identity header (monogram + unverified badge) ──────────────
 * Text-only monogram placeholder — never a remote client-supplied logo, per
 * client-display:676 (untrusted logo_uri MUST NOT be fetched/rendered for an
 * unverified client). */
.hosted-ui-client-identity {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}
.hosted-ui-client-monogram {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.5rem;
  height: 2.5rem;
  border-radius: var(--radius);
  background: var(--muted);
  color: var(--muted-foreground);
  font-weight: 600;
  font-size: 0.9375rem;
  letter-spacing: 0.02em;
  flex-shrink: 0;
}
.hosted-ui-client-identity-body {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  min-width: 0;
}
.hosted-ui-client-identity-name {
  font-weight: 600;
  font-size: 1rem;
}
.hosted-ui-client-identity-domain {
  font-size: 0.8125rem;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
/* Trust status as a neutral fact line, not a badge. The unverified state is
 * unconditional today (no trust registry exists), and a badge that cannot
 * vary reads as a warning about an app that has done nothing wrong. */
.hosted-ui-client-trust {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--muted-foreground);
}
.hosted-ui-client-trust[data-trust="registered"] {
  color: var(--human, var(--foreground));
  font-weight: 600;
}
.hosted-ui-client-policy-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 0.5rem;
  font-size: 0.8125rem;
}
.hosted-ui-client-policy-links a {
  color: var(--muted-foreground);
  text-decoration: underline;
}

/* ─── Hosted-ui layout ──────────────────────────────────────────────── */
.hosted-ui-page {
  max-width: 640px;
  margin: 0 auto;
  padding: 2.5rem 1.5rem 4rem;
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

.hosted-ui-header {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding-bottom: 0.25rem;
}

/* The instance is the header's only identity, so it carries the weight the
 * PDPP wordmark used to take. */
.hosted-ui-provider {
  font-weight: 600;
  font-size: 0.9375rem;
  letter-spacing: -0.01em;
  color: var(--foreground);
}

.hosted-ui-footer {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
  color: var(--muted-foreground);
}
.hosted-ui-footer-attribution-link {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  color: inherit;
  text-decoration: none;
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-footer-attribution-link:hover .hosted-ui-footer-attribution {
  text-decoration: underline;
}
}
.hosted-ui-footer-attribution {
  font-size: 0.75rem;
  letter-spacing: 0.01em;
}

.hosted-ui-mark { display: block; }

/* Allow and Cancel as a pair, primary rightmost. */
.hosted-ui-decision-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  margin-top: 1.5rem;
}

.hosted-ui-intro {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.hosted-ui-recovery-intro > :is(h2, p) { margin: 0; }
.hosted-ui-intro .pdpp-body-lg {
  color: var(--muted-foreground);
  max-width: 50ch;
}

.hosted-ui-surface {
  padding: 1.25rem 1.25rem 1.125rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.hosted-ui-surface > * + * { margin-top: 0; }

.hosted-ui-kv {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.375rem 1rem;
  margin: 0;
  padding: 0;
}
.hosted-ui-kv dt {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--muted-foreground);
}
.hosted-ui-kv dd {
  font-size: 0.875rem;
  margin: 0;
  color: var(--foreground);
  word-break: break-word;
}
.hosted-ui-kv code {
  font-size: 0.8125rem;
  color: var(--foreground);
}

.hosted-ui-streams {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.hosted-ui-streams li {
  border: 1px solid var(--border);
  background: var(--card);
  border-radius: var(--radius);
  padding: 0.5rem 0.75rem;
  font-size: 0.8125rem;
}
.hosted-ui-streams .hosted-ui-stream-name {
  font-family: var(--font-mono);
  font-weight: 500;
  color: var(--foreground);
}
.hosted-ui-streams .hosted-ui-stream-meta {
  color: var(--muted-foreground);
  margin-left: 0.5rem;
  font-family: var(--font-mono);
  font-size: 0.75rem;
}

.hosted-ui-option-group {
  display: grid;
  gap: 0.625rem;
  margin: 0 0 1rem;
}

.hosted-ui-option {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.75rem;
  align-items: start;
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--card);
  cursor: pointer;
}

@media (hover: hover) and (pointer: fine) {

.hosted-ui-option:hover {
  background: var(--muted);
}
}

.hosted-ui-option:has(input:checked) {
  border-color: var(--primary);
  box-shadow: 0 0 0 1px var(--primary);
}

:is(.hosted-ui-option, .hosted-ui-stream-option, .hosted-ui-source-toggle) > :where(input[type="checkbox"]) {
  width: var(--scale-18);
  height: var(--scale-18);
  flex: none;
  accent-color: var(--primary);
}
.hosted-ui-option input {
  margin: 0.2rem 0 0;
}

.hosted-ui-option-body {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.hosted-ui-option-title {
  font-size: 0.9375rem;
  font-weight: 600;
  line-height: 1.35;
  color: var(--foreground);
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 0.35rem;
}

.hosted-ui-connector-type {
  color: var(--foreground);
}

.hosted-ui-connection-name {
  font-weight: 400;
  font-size: 0.875rem;
  color: var(--muted-foreground);
}

.hosted-ui-connection-name::before {
  content: '·';
  margin-right: 0.35rem;
  color: var(--muted-foreground);
}

/* Under a service head the row names only its account, so the name is the row's title. */
.hosted-ui-option-source[data-grouped="true"] .hosted-ui-connection-name {
  font-weight: 600;
  font-size: inherit;
  color: var(--foreground);
}

.hosted-ui-option-source[data-grouped="true"] .hosted-ui-connection-name::before {
  content: none;
}

.hosted-ui-service-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.75rem 0 0.25rem;
  font-weight: 600;
}

.hosted-ui-option-meta {
  font-size: 0.75rem;
  line-height: 1.45;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}

/* Per-row provenance, shown ONLY where rows genuinely differ. The uniform
 * "connector" badge and its "All sources below are connector-backed" summary
 * are gone: source.kind's audience is the client, and a value identical on
 * every row carried zero bits while occupying a slot on all of them. What
 * survives is the mixed-kind case, worded as a consequence for the owner
 * rather than as the raw enum. */
.hosted-ui-option-source-kind {
  display: block;
  margin-top: 0.25rem;
  font-size: 0.75rem;
  color: var(--muted-foreground);
}
.hosted-ui-fields-timerange-summary {
  margin: 0 0 0.5rem;
  font-size: 0.8125rem;
  color: var(--muted-foreground);
}

.hosted-ui-option-source {
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  padding: 0;
  margin: 0;
  background: transparent;
}
.hosted-ui-option-source-legend {
  padding: 0;
  display: block;
  width: 100%;
}
.hosted-ui-option-source-legend .hosted-ui-option {
  background: transparent;
  border: none;
  box-shadow: none;
  padding: 0.75rem 0;
  margin: 0;
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-option-source-legend .hosted-ui-option:hover {
  background: transparent;
}
}
.hosted-ui-option-source-legend .hosted-ui-option:has(input:checked) {
  border: none;
  box-shadow: none;
}

.hosted-ui-option-streams {
  display: grid;
  gap: 0.375rem;
  padding: 0.5rem 0.25rem 0.25rem 1.75rem;
  border-top: 1px solid var(--border);
}

.hosted-ui-option-streams-empty {
  margin: 0.5rem 0 0;
  padding: 0 0.25rem 0.25rem 1.75rem;
  font-size: 0.8125rem;
  color: var(--muted-foreground);
}

.hosted-ui-stream-option {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.625rem;
  align-items: start;
  font-size: 0.8125rem;
  padding: 0.25rem 0;
  cursor: pointer;
}
.hosted-ui-stream-option input {
  margin: 0.2rem 0 0;
}
.hosted-ui-stream-option-body {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.hosted-ui-access-mode {
  min-width: 0;
  display: grid;
  gap: 0.375rem;
  margin: 0;
  padding: 0.75rem 0;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
}
.hosted-ui-access-mode-legend {
  padding: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  letter-spacing: normal;
  text-transform: none;
  color: var(--foreground);
}
.hosted-ui-access-mode-option {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.625rem;
  align-items: start;
  padding: 0.5rem 0;
  cursor: pointer;
  font-size: 0.8125rem;
}
.hosted-ui-access-mode-option input {
  margin: 0.2rem 0 0;
  accent-color: var(--primary);
}
.hosted-ui-access-mode-body {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}
.hosted-ui-access-mode-label {
  font-weight: 600;
  color: var(--foreground);
}

.hosted-ui-actions {
  display: flex;
  gap: 0.75rem;
  flex-wrap: wrap;
  align-items: center;
}

.hosted-ui-button {
  appearance: none;
  border-radius: var(--radius-control);
  padding: 0.625rem 1.125rem;
  font-size: 0.9375rem;
  font-weight: 500;
  line-height: 1.2;
  font-family: inherit;
  cursor: pointer;
  min-height: 44px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  transition: none;
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-button:hover { background: var(--muted); }
}
.hosted-ui-button[data-variant="primary"] {
  background: var(--human);
  color: var(--human-foreground);
  border-color: transparent;
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-button[data-variant="primary"]:hover {
  filter: brightness(0.94);
}
}
/* The refusal. Declining is not an error and is not dressed as one — but it
 * must not read as a second primary either. Copper (--human) is reserved for
 * the owner's consent act, so Allow is the only filled control in the pair. */
.hosted-ui-button[data-variant="ghost"] {
  background: transparent;
  color: var(--muted-foreground);
  border-color: var(--border);
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-button[data-variant="ghost"]:hover {
  background: var(--muted);
  color: var(--foreground);
}
}
.hosted-ui-button[data-variant="danger"] {
  color: var(--destructive);
  border-color: var(--border);
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-button[data-variant="danger"]:hover {
  background: color-mix(in oklch, var(--destructive) 8%, transparent);
}
}

.hosted-ui-form { display: contents; }

.hosted-ui-field {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.hosted-ui-field label {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--muted-foreground);
}
.hosted-ui-field input {
  font: inherit;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--input);
  border-color: light-dark(var(--input), var(--control-border));
  border-radius: var(--radius-control);
  background: var(--card);
  color: var(--foreground);
}
.hosted-ui-field input:focus-visible {


  border-color: var(--primary);
}

/* The line under a new-password box: what it takes, and the Show control. */
.hosted-ui-field-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin: 0;
}
.hosted-ui-field-hint button {
  min-height: 44px;
  padding: 0 0.25rem;
  border: 0;
  background: transparent;
  color: var(--primary);
  font: inherit;
  cursor: pointer;
}

.hosted-ui-code {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 1.75rem;
  font-weight: 600;
  letter-spacing: 0.25em;
  color: var(--primary);
}

.hosted-ui-error {
  border: 1px solid color-mix(in oklch, var(--destructive) 25%, transparent);
  background: color-mix(in oklch, var(--destructive) 6%, transparent);
  color: var(--destructive);
  padding: 0.625rem 0.875rem;
  border-radius: var(--radius);
  font-size: 0.875rem;
}

.hosted-ui-warning {
  border: 1px solid color-mix(in oklch, var(--warning) 45%, transparent);
  background: color-mix(in oklch, var(--warning) 8%, transparent);
  color: var(--foreground);
  padding: 0.75rem 0.875rem;
  border-radius: var(--radius);
  font-size: 0.875rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
.hosted-ui-warning-title {
  font-weight: 600;
  font-size: 0.8125rem;
  letter-spacing: 0.025em;
  text-transform: uppercase;
  color: var(--warning);
}
.hosted-ui-warning-body {
  color: var(--foreground);
}

.hosted-ui-result {
  display: flex;
  align-items: flex-start;
  gap: 0.875rem;
}
.hosted-ui-result-mark {
  width: 2rem;
  height: 2rem;
  border-radius: var(--radius);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.875rem;
  font-weight: 600;
  flex-shrink: 0;
}
.hosted-ui-result-mark[data-tone="success"] {
  background: color-mix(in oklch, var(--success) 14%, transparent);
  color: var(--success);
}
.hosted-ui-result-mark[data-tone="neutral"] {
  background: var(--muted);
  color: var(--muted-foreground);
}
.hosted-ui-result-mark[data-tone="danger"] {
  background: color-mix(in oklch, var(--destructive) 12%, transparent);
  color: var(--destructive);
}
.hosted-ui-result-body {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}

.hosted-ui-footnote {
  color: var(--muted-foreground);
  font-size: 0.75rem;
  margin-top: 0.5rem;
}

/* ─── Disclosure control ────────────────────────────────────────────────
 * The accordion's disclosure affordance used to be an ::after generated text
 * ("Choose data" / "Hide data") with no hit target of its own, sharing one
 * row with a checkbox that does something entirely different: the checkbox
 * grants the source, the disclosure only reveals its streams. On a phone one
 * tap had two plausible outcomes, and the generated text could not be
 * targeted, labelled, or sized.
 *
 * It is a real element now, with its own hit area, sitting beside the
 * checkbox rather than on top of it. */
.hosted-ui-disclosure {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  min-height: 44px;
  min-width: 44px;
  padding: 0 0.5rem;
  border: none;
  background: transparent;
  color: var(--muted-foreground);
  font: inherit;
  font-size: 0.75rem;
  cursor: pointer;
  flex-shrink: 0;
}
@media (hover: hover) and (pointer: fine) {
.hosted-ui-disclosure:hover { color: var(--foreground); }
}
.hosted-ui-disclosure-chevron {
  display: block;
  transition: none;
}
.hosted-ui-option-source[open] .hosted-ui-disclosure-chevron {
  transform: rotate(90deg);
}
/* The scope and held-data folds draw the same chevron as a source row,
   turning the same way when the fold is open; the native triangle goes. */
[data-approval-chevron] {
  display: block;
  flex: none;
  color: var(--muted-foreground);
}
details[open] > summary [data-approval-chevron] {
  transform: rotate(90deg);
}
.hosted-ui-scope-summary,
summary[data-approval-held-toggle] {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  list-style: none;
  cursor: pointer;
}
.hosted-ui-scope-summary::-webkit-details-marker,
summary[data-approval-held-toggle]::-webkit-details-marker {
  display: none;
}
.hosted-ui-disclosure-label { white-space: nowrap; }

/* ─── Small screens ─────────────────────────────────────────────────────
 * There were no width breakpoints at all before this — the only two @media
 * blocks in the file were prefers-color-scheme. A consent screen is a
 * thing people reach from a phone, mid-task, from an app that just redirected
 * them. */
@media (max-width: 600px) {
  .hosted-ui-page {
    padding: 1.5rem 1rem 6.5rem;
    gap: 1.25rem;
  }

  /* Full-bleed sheets with 16px gutters: on a narrow viewport the card inset
   * costs horizontal room the stream labels need more than the border does. */
  .hosted-ui-surface {
    padding: 1rem;
  }

  /* Touch floor. Native checkboxes render ~13-16px; the label row around
   * them is what the finger actually lands on, so the floor goes there. */
  .hosted-ui-button,
  .hosted-ui-option,
  .hosted-ui-stream-option,
  .hosted-ui-access-mode-option {
    min-height: 44px;
  }
  .hosted-ui-access-mode-option {
    align-items: center;
  }
  /* A source row's tick box stays level with its first line, as on desktop,
     instead of centring against the whole multi-line entry. */
  .hosted-ui-option {
    align-items: start;
  }
  .hosted-ui-option input,
  .hosted-ui-stream-option input,
  .hosted-ui-source-toggle input,
  .hosted-ui-access-mode-option input {
    width: 20px;
    height: 20px;
    margin: 0;
  }

  /* The decision pair stays reachable. Our scope list is far longer than the
   * five-row scope cards the prior-art corpus ships, so burying Allow and
   * Cancel past the end of it is the one place a sticky bar earns itself. */
  .hosted-ui-decision-actions {
    position: sticky;
    bottom: 0;
    z-index: 1;
    margin: 1.5rem -1rem 0;
    padding: 0.75rem 1rem;
    border-top: 1px solid var(--border);
    background: var(--background);
  }
  .hosted-ui-decision-actions .hosted-ui-button {
    flex: 1 1 auto;
  }

  /* Bulk controls wrap instead of overflowing. */
  .hosted-ui-actions {
    gap: 0.5rem;
  }

  .hosted-ui-option-streams {
    padding-left: 1rem;
  }

  /* Two columns of a max-content label plus prose is a desktop shape. At
   * 390px it squeezes the value into a ~20ch gutter and wraps every sentence
   * to five lines. Stack the label above its value instead. */
  .hosted-ui-kv {
    grid-template-columns: 1fr;
    gap: 0.125rem;
  }
  .hosted-ui-kv dd + dt {
    margin-top: 0.625rem;
  }
}

/* ─── DataConnect server pages ────────────────────────────────────────
   Shared by setup, sign-in, approval and device pages. Their palette is the
   console's own (hosted-ui-tokens.generated.css), the same as every hosted page. */
.hosted-ui-page.hosted-ui-console-page {
  max-width: 400px;
  min-height: 100vh;
  padding: 2.5rem 1.25rem 3rem;
  gap: 2rem;
}
.hosted-ui-console-page .hosted-ui-header {
  justify-content: center;
  gap: 0.625rem;
  padding: 0;
}
.hosted-ui-product-link { display: inline-flex; align-items: center; gap: var(--gap-inline); text-decoration: none; }
.hosted-ui-console-page .hosted-ui-provider {
  font-size: 0.9375rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.hosted-ui-console-page .hosted-ui-footer,
.hosted-ui-console-page .pdpp-eyebrow {
  display: none;
}
.hosted-ui-console-page .hosted-ui-intro {
  gap: 0.625rem;
}
.hosted-ui-console-page .pdpp-display {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.022em;
}
.hosted-ui-console-page .pdpp-body-lg {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 1rem;
  line-height: 1.5;
}
.hosted-ui-console-page .hosted-ui-surface {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.hosted-ui-console-page .hosted-ui-field {
  gap: 0.5rem;
  margin-top: 1rem;
}
.hosted-ui-console-page .hosted-ui-field label {
  color: var(--foreground);
  font-size: 0.8125rem;
  font-weight: 500;
}
.hosted-ui-console-page .hosted-ui-field input {
  width: 100%;
  min-height: 42px;
  border-radius: var(--radius-control);
  background: var(--card);
}
.hosted-ui-console-page .hosted-ui-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 0.875rem;
  border-radius: var(--radius-control);
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.2;
}
.hosted-ui-console-page .hosted-ui-button[data-variant="primary"] {
  background: var(--foreground);
  color: var(--background);
  border-color: var(--foreground);
}
.hosted-ui-console-page .hosted-ui-actions {
  margin-top: 1.25rem;
  width: 100%;
}
.hosted-ui-console-page .hosted-ui-actions > .hosted-ui-button {
  width: 100%;
}
.hosted-ui-console-page .hosted-ui-consent-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
  gap: var(--gap-inline);
}
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-actions {
  margin-top: 0;
}
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-button {
  width: 100%;
}
.hosted-ui-console-page .hosted-ui-error {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--destructive);
  font-size: 0.8125rem;
}
.hosted-ui-console-page .hosted-ui-kv {
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}
.hosted-ui-console-page a.hosted-ui-button {
  text-decoration: none;
}
.hosted-ui-console-page .hosted-ui-result-mark {
  display: none;
}
.hosted-ui-console-page .hosted-ui-details {
  margin-top: 0.5rem;
  color: var(--muted-foreground);
  font-size: 0.8125rem;
}
.hosted-ui-console-page .hosted-ui-details > summary {
  color: var(--primary);
  cursor: pointer;
  min-height: 44px;
  display: flex;
  align-items: center;
}
/* Technical details, drawn the one way the console draws it on every
   server approval page (picker, batch and single request alike): the
   quiet grey underlined link, never a blue link or a native triangle. */
[data-approval-foot="technical"] > summary,
.hosted-ui-console-page [data-approval-foot="technical"] > summary {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: var(--muted-foreground);
  text-decoration: underline;
  list-style: none;
  cursor: pointer;
}
[data-approval-foot="technical"] > summary::-webkit-details-marker {
  display: none;
}
p[data-approval-foot="technical"] > a,
.hosted-ui-console-page p[data-approval-foot="technical"] > a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: var(--muted-foreground);
  text-decoration: underline;
}
.hosted-ui-console-page .hosted-ui-details dd {
  overflow-wrap: anywhere;
}
.hosted-ui-console-page .hosted-ui-consent-summary {
  display: grid;
  gap: 0.5rem;
}
.hosted-ui-console-page .hosted-ui-consent-summary > p {
  margin: 0.5rem 0 0;
  color: var(--muted-foreground);
  font-size: 0.875rem;
  line-height: 1.5;
}
.hosted-ui-console-page .hosted-ui-client-trust {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 0.8125rem;
}
.hosted-ui-console-page .hosted-ui-trust-verified {
  color: var(--success);
  font-weight: 500;
}
.hosted-ui-console-page .hosted-ui-consent-source {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 44px;
  border-bottom: 1px solid var(--border);
  font-size: 0.9375rem;
}
.hosted-ui-console-page .hosted-ui-consent-source input {
  width: 18px;
  height: 18px;
  margin: 0;
  accent-color: var(--foreground);
}
.hosted-ui-console-page .hosted-ui-batch-sources {
  display: grid;
  gap: 0.25rem;
}
.hosted-ui-console-page .hosted-ui-consent-source-row {
  border-bottom: 1px solid var(--border);
}
.hosted-ui-console-page .hosted-ui-consent-source-row > .hosted-ui-consent-source {
  border-bottom: 0;
}
.hosted-ui-console-page .hosted-ui-consent-source-row > .hosted-ui-details {
  margin-top: 0;
}
.hosted-ui-console-page .hosted-ui-consent-source-row > .hosted-ui-details > summary {
  padding-left: 2.5rem;
}
.hosted-ui-console-page .hosted-ui-consent-pair > form {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-actions {
  display: grid;
  align-items: stretch;
  margin: 0;
}
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-actions > form {
  display: flex;
  flex-direction: column;
}
.hosted-ui-console-page .hosted-ui-consent-pair > form > .hosted-ui-button,
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-actions > form > .hosted-ui-button {
  flex: 1;
}
/* The reason Allow is off spans the row on every page that has one, so the two buttons stay a pair beneath it. */
.hosted-ui-console-page .hosted-ui-consent-pair > [data-approval-foot="reason"] {
  grid-column: 1 / -1;
  margin: 0;
}
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-button[data-variant="ghost"] {
  color: var(--foreground);
  border-color: var(--border);
}
.hosted-ui-console-page .hosted-ui-code {
  font-family: var(--font-sans);
  font-size: 0.9375rem;
  letter-spacing: 0.08em;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 600px) {
  .hosted-ui-page.hosted-ui-console-page {
    padding: 1.5rem 1rem 3rem;
    gap: 1.75rem;
  }
  .hosted-ui-console-page .pdpp-display {
    font-size: 23px;
  }
}

@media (max-width: 480px) {
  .hosted-ui-console-page .hosted-ui-consent-pair {
    gap: 0.5rem;
  }
  .hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-button {
    padding-inline: 0.5rem;
  }
}
@media (max-width: 18rem) {
  .hosted-ui-console-page .hosted-ui-consent-pair {
    grid-template-columns: minmax(0, 1fr);
  }
}
/* The approval actions follow the decision facts in reading order. */
.hosted-ui-console-page:has(.hosted-ui-consent-pair) { gap: var(--group-gap, var(--gap-stack)); }
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-warning-title { color: var(--foreground); }
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(button,summary,a,label) { min-height: 44px; align-content: center; }
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-source-toggles { display: none; }
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-button { min-height: 44px; }
.hosted-ui-console-page:has(.hosted-ui-consent-pair) a { display: inline-flex; align-items: center; }
.hosted-ui-console-page:has(.hosted-ui-consent-pair) input:not([type="checkbox"]) { min-height: 44px; }
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.hosted-ui-narrow-stream,.hosted-ui-narrow-field) { display: inline-flex; min-height: 44px; align-items: center; gap: 8px; padding-inline: 4px; }
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-source-toggle { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; min-height: 44px; margin: 0; }
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-source-toggle input { margin: 0; }
/* The rule above gives the tick a display, which would show it while still marked hidden. */
.hosted-ui-console-page .hosted-ui-consent-pair > .hosted-ui-source-toggle[hidden] { display: none; }
.hosted-ui-client-mark { flex: 0 0 40px; object-fit: contain; padding: 7px; border-radius: 8px; }
.hosted-ui-console-page .hosted-ui-consent-source[data-approval-type] {
  align-items: flex-start;
  padding-block: var(--scale-8);
}
.hosted-ui-reviewed-check { flex: 0 0 18px; line-height: inherit; }
.hosted-ui-consent-head { display: flex; align-items: flex-start; gap: 12px; }
.hosted-ui-consent-head .hosted-ui-client-monogram { flex: 0 0 40px; }
.hosted-ui-consent-identity .hosted-ui-authorship { border: 0; padding: 0; }
.hosted-ui-consent-identity { display: flex; flex-direction: column; gap: 8px; }

/* The console's warning: orange words after an orange dot. */
.hosted-ui-approval-attention {
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  margin: 0;
  color: var(--attention, var(--warning));
}
.hosted-ui-approval-attention::before {
  content: "";
  flex: 0 0 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}
/* A label and its line sit as close as on the console's page: the gap is the column's, not the paragraphs'. */
.hosted-ui-consent-identity [data-approval-identity] { display: grid; gap: 4px; }
.hosted-ui-consent-identity [data-approval-identity] > p { margin: 0; }
/* The purpose this server wrote is a note in the column: its gap is the only space, as on the console's page. */
.hosted-ui-consent-identity p[data-authorship="protocol"] { margin: 0; }
.hosted-ui-consent-source-mark {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: calc(var(--scale-24) + var(--scale-4));
  height: calc(var(--scale-24) + var(--scale-4));
}
.hosted-ui-consent-source-mark > svg {
  width: 60%;
  height: 60%;
}
.hosted-ui-consent-source-letter {
  border-radius: 25%;
  font-weight: 600;
}
[data-approval-field-limit]:empty { display: none; }
.hosted-ui-approval-copies {
  grid-column: 1 / -1;
  min-width: 0;
}
/* The picker scrolls separately above the decision buttons. Details follow the form. */
.hosted-ui-console-page:has(.hosted-ui-picker-scroll) {
  block-size: 100dvh;
  min-block-size: 0;
  padding-block-end: env(safe-area-inset-bottom);
}
.hosted-ui-console-page > .hosted-ui-surface:has(.hosted-ui-picker-scroll),
[data-hosted-mcp-picker-form]:has(> .hosted-ui-picker-scroll) {
  flex: 1;
  min-block-size: 0;
}
[data-hosted-mcp-picker-form]:has(> .hosted-ui-picker-scroll) {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
}
.hosted-ui-picker-scroll {
  display: flex;
  flex-direction: column;
  gap: var(--gap-stack);
  overflow-y: auto;
  scroll-padding-block: var(--pad-block);
}
.hosted-ui-picker-scroll > * {
  flex-shrink: 0;
}
.hosted-ui-picker-scroll + .hosted-ui-consent-pair {
  margin-block-start: 0;
  padding-block: var(--pad-block) var(--pad-sticky-end);
  background: var(--background);
  border-top: var(--hairline) solid var(--border);
}
.hosted-ui-consent-pair > [data-approval-summary] {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--foreground);
}
/* The pinned bar holds the summary, the tick, the reason and both buttons, so it spends little on air between them: on a
   phone it must fit inside a third of the window, and it must leave the terms above it in view on a first screen. */
.hosted-ui-console-page .hosted-ui-picker-scroll + .hosted-ui-consent-pair {
  row-gap: 4px;
  padding-block: 6px;
}
.hosted-ui-console-page .hosted-ui-picker-scroll + .hosted-ui-consent-pair > :is([data-approval-foot="summary"], [data-approval-foot="reason"]) {
  font-size: var(--approval-meta-size);
  line-height: 1.3;
}
.hosted-ui-console-page .hosted-ui-picker-scroll + .hosted-ui-consent-pair > .hosted-ui-source-toggle { min-height: 30px; }
/* The foot of the server's request and review pages is the same bar, so it is as compact and, while it fits (the script
   asks the same question the picker's does), it stays at the bottom of the window as the page scrolls. Until the script
   has measured it, and without scripts, it follows the end of the page. */
.hosted-ui-console-page > .hosted-ui-consent-pair[data-approval-bar] {
  row-gap: 4px;
  padding-block: 6px;
}
.hosted-ui-console-page > .hosted-ui-consent-pair[data-approval-bar] > :is([data-approval-foot="summary"], [data-approval-foot="reason"]) {
  font-size: var(--approval-meta-size);
  line-height: 1.3;
}
.hosted-ui-console-page > .hosted-ui-consent-pair[data-approval-bar] > .hosted-ui-source-toggle { min-height: 30px; }
.hosted-ui-console-page > .hosted-ui-consent-pair[data-approval-bar="pinned"] {
  position: sticky;
  inset-block-end: 0;
  z-index: 1;
  background: var(--background);
  border-top: var(--hairline) solid var(--border);
}
/* A decision bar too tall to pin (the script's call: see approvalBarPinned) follows the end of the page, with the
   same summary beside the same buttons. Nothing is fixed, so nothing covers a sentence, and the page scrolls
   whole, so both buttons are reachable at any size or zoom. */
.hosted-ui-console-page:has([data-approval-bar="flow"]) { block-size: auto; }
.hosted-ui-console-page:has([data-approval-bar="flow"]) .hosted-ui-picker-scroll { overflow: visible; }
.hosted-ui-decision-actions[data-approval-bar="flow"] { position: static; }
/* While the picker's bar is pinned it sits at the bottom of the window itself: no page padding
   below it (the small-screen page padding would otherwise leave it floating above the bottom,
   over the end of the scrolling terms), and the scrolling terms keep a bar's height of clearance
   at their end so a length choice scrolled into view never lands under the bar. The clearance is
   the most a pinned bar may take: a third of a 390x420 window. */
.hosted-ui-console-page:has(.hosted-ui-picker-scroll):has([data-approval-bar="pinned"]) {
  block-size: 100dvh;
  padding-block-end: 0;
}
.hosted-ui-picker-scroll {
  min-block-size: 0;
  scroll-padding-block-end: 9rem;
}
.hosted-ui-console-page .hosted-ui-picker-scroll + .hosted-ui-consent-pair[data-approval-bar="pinned"] {
  position: sticky;
  inset-block-end: 0;
  z-index: 1;
  background: var(--background);
  border-top: var(--hairline) solid var(--border);
}
.hosted-ui-consent-kinds > :is([data-approval-note], [data-approval-source-count]) { margin: 0; }
.hosted-ui-consent-after { display: flex; flex-direction: column; gap: var(--gap-inline); }
.hosted-ui-consent-source-glyph {
  border-radius: 26%;
  overflow: hidden;
  box-shadow: var(--shadow-tile);
}
.hosted-ui-consent-source-glyph > svg:not([fill]) { fill: currentColor; }
.hosted-ui-consent-source-mask {
  background: var(--foreground);
  mask-position: center;
  mask-repeat: no-repeat;
  mask-size: 60% 60%;
}

/* Approval-only type roles. Other hosted pages retain their existing size scale. */
.hosted-ui-console-page:has(.hosted-ui-consent-pair) {
  letter-spacing: var(--approval-tracking);
  font-feature-settings: var(--approval-font-features);
  font-variation-settings: var(--approval-font-variations);
  font-optical-sizing: var(--approval-optical-sizing);
  font-synthesis: var(--approval-font-synthesis);
  text-rendering: var(--approval-text-rendering);
  -webkit-font-smoothing: var(--approval-font-smoothing);
  font-stretch: var(--approval-font-stretch);
  font-kerning: var(--approval-font-kerning);
  font-size: var(--approval-row-size);
  line-height: var(--approval-row-leading);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .pdpp-display {
  letter-spacing: var(--approval-title-tracking);
  font-size: var(--approval-title-size);
  font-weight: var(--approval-title-weight);
  line-height: var(--approval-title-leading);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.pdpp-body,.pdpp-body-lg,.hosted-ui-consent-source) {
  font-size: var(--approval-row-size);
  line-height: var(--approval-row-leading);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.hosted-ui-surface, .hosted-ui-picker-duration, .hosted-ui-picker-sources) > h2.pdpp-title {
  margin: 0 0 var(--gap-label);
  font-size: var(--text-label);
  font-weight: var(--weight-label);
  line-height: var(--leading-second);
  color: var(--muted-foreground);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-identity [data-authorship="client"] p:not([data-authorship="protocol"]) {
  font-size: var(--approval-intro-size);
  font-weight: var(--approval-intro-weight);
  line-height: var(--approval-intro-leading);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.hosted-ui-option-title,.hosted-ui-consent-kinds [data-authorship="protocol"] .hosted-ui-consent-source) {
  font-weight: var(--approval-row-weight);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.pdpp-caption,.pdpp-eyebrow,.hosted-ui-kv dt,.hosted-ui-stream-meta,.hosted-ui-client-claim-disclaimer,.hosted-ui-client-identity-domain,.hosted-ui-client-trust,.hosted-ui-client-policy-links) {
  font-weight: var(--approval-meta-weight);
  font-size: var(--approval-meta-size);
  line-height: var(--approval-meta-leading);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) :is(.hosted-ui-button,.hosted-ui-source-toggle,label) {
  text-rendering: var(--approval-control-rendering);
  font-size: var(--approval-control-size);
  font-weight: var(--approval-control-weight);
}
.hosted-ui-console-page .hosted-ui-consent-pair .hosted-ui-button {
  line-height: var(--approval-action-leading);
  font-size: var(--approval-action-size);
  font-weight: var(--approval-action-weight);
}

/* Match the console approval's task measure and outlined action, without changing other hosted pages.
   The head is never wider than the page's column: wider, it was centred past both edges and the title
   lost its first letters on a desktop ("sistant wants to read Steam"). Its title wraps instead. */
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-head {
  align-self: center;
  width: min(100%, 42rem);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-head > .hosted-ui-intro {
  min-width: 0;
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-pair .hosted-ui-button[data-variant="ghost"] {
  border: 1.5px solid var(--control-border);
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-head .hosted-ui-client-monogram {
  color: oklch(var(--monogram-text-lightness, 0.55) 0.12 var(--pdpp-monogram-hue));
  background: oklch(0.55 0.12 var(--pdpp-monogram-hue) / 12%);
  box-shadow: inset 0 0 0 1px oklch(var(--monogram-edge-lightness, 0.55) 0.12 var(--pdpp-monogram-hue) / var(--monogram-edge-opacity, 42%));
}
.hosted-ui-console-page:has(.hosted-ui-consent-pair) .hosted-ui-consent-account {
  display: block;
  color: var(--muted-foreground);
  font-size: var(--approval-meta-size);
  line-height: var(--approval-meta-leading);
}

` + motionTokens + interactionRules + approvalPageRules;

// ─── Render helpers ──────────────────────────────────────────────────────────

/**
 * Render a complete hosted HTML document. All hosted reference pages go
 * through this so they share head, CSS, and brand header.
 */
export function normalizeHostedThemeChoice(value: unknown): HostedThemeChoice {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function readHostedThemeChoiceFromCookieHeader(cookieHeader: unknown): HostedThemeChoice {
  if (typeof cookieHeader !== "string" || !cookieHeader) {
    return "system";
  }
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    if (name !== HOSTED_UI_THEME_COOKIE_NAME) {
      continue;
    }
    const raw = part.slice(eq + 1).trim();
    try {
      return normalizeHostedThemeChoice(decodeURIComponent(raw));
    } catch {
      return normalizeHostedThemeChoice(raw);
    }
  }
  return "system";
}

export function renderHostedDocument({
  title,
  providerName,
  body,
  themeChoice = "system",
  consoleStyle = false,
  approval = false,
}: HostedDocumentArgs): string {
  const safeTitle = escapeHtml(title);
  const safeThemeChoice = normalizeHostedThemeChoice(themeChoice);
  const regularFont = HOSTED_UI_FONTS.find(font => font.style === "normal");
  // The mark is an inline SVG with hardcoded fills, not CSS-token-driven, so
  // it can't react to `system` at paint time the way the token sheet does.
  // Only an explicit `dark` choice gets the night palette; `system` and
  // `light` both render the light mark (matches the pre-existing default).
  const markSurface = safeThemeChoice === "dark" ? "dark" : "light";
  return `<!DOCTYPE html>
<html lang="en" data-theme="${safeThemeChoice}"${consoleStyle ? ' data-console-style="true"' : ""}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${safeTitle}</title>
<link rel="stylesheet" href="${HOSTED_UI_CSS_PATH}" />
${regularFont ? `<link rel="preload" href="${regularFont.url}" as="font" type="font/ttf" crossorigin="anonymous" />` : ""}
</head>
<body ${HOSTED_UI_BRAND_MARKER}>
<main class="hosted-ui-page${consoleStyle ? " hosted-ui-console-page" : ""}"${approval === "decision" ? ' data-approval-page="decision"' : approval ? " data-approval-page" : ""} aria-labelledby="hosted-ui-page-title">
${renderBrandHeader({ providerName, productBrand: consoleStyle })}
${body}
${consoleStyle ? "" : renderBrandFooter({ surface: markSurface })}
</main>
</body>
</html>`;
}

/**
 * Brand header: the instance identity, alone.
 *
 * This previously rendered a PDPP mark, the wordmark `PDPP`, a monogram
 * derived from `PDPP_INSTANCE_NAME`, and then the instance name — four marks
 * for one party, reading at screenshot scale as the unexplained token
 * "PDPP TD". Two separate errors:
 *
 *  - The monogram was unstyled (`hosted-ui-instance-monogram` appeared in the
 *    markup and never in the stylesheet), so it was bare text beside the
 *    wordmark. More basically, spec-core.md:676's monogram rule governs the
 *    CLIENT — it is a safety fallback for an app whose logo must not be
 *    fetched. Applying it to the operator inverts it: the server is the one
 *    party on this page whose identity is not in question.
 *  - Branding consent with the protocol is a category error. Consent screens
 *    are branded with the party the owner trusts and is accountable to. Here
 *    that is the instance; PDPP is the plumbing, and plumbing does not get
 *    the letterhead.
 *
 * PDPP survives as a quiet footer attribution (`renderBrandFooter`) — where
 * Plaid puts its own wordmark on a bank-branded screen.
 */
export function renderBrandHeader({ providerName, productBrand = false }: {
  providerName: unknown;
  productBrand?: boolean;
}): string {
  const safeProvider = escapeHtml(String(providerName ?? ""));
  if (productBrand) {
    return `<header class="hosted-ui-header" data-approval-brand>
  <a class="hosted-ui-product-link" href="/">
    ${renderDataConnectMark({ title: "" })}
    <span class="hosted-ui-provider" aria-label="DataConnect">DataConnect</span>
  </a>
</header>`;
  }
  return `<header class="hosted-ui-header">
  <span class="hosted-ui-provider" aria-label="Provider">${safeProvider}</span>
</header>`;
}

/**
 * Quiet protocol attribution, at the foot of every hosted page. This is where
 * the PDPP mark belongs: honest about what runs the flow, without competing
 * with the instance for the header.
 */
export function renderBrandFooter({ surface = "light" }: { surface?: "light" | "dark" } = {}): string {
  return `<footer class="hosted-ui-footer">
  <a class="hosted-ui-footer-attribution-link" href="https://pdpp.dev">
  ${renderPdppMark({ size: 14, surface })}
  <span class="hosted-ui-footer-attribution">Secured by PDPP</span>
  </a>
</footer>`;
}

/**
 * Eyebrow + heading + optional lede. The heading gets id="hosted-ui-page-title"
 * so the <main> labelled-by reference lands on something real.
 */
export function renderPageIntro({ eyebrow, title, lede }: PageIntroArgs = {}): string {
  const parts: string[] = [];
  if (eyebrow) {
    parts.push(`<span class="pdpp-eyebrow">${escapeHtml(eyebrow)}</span>`);
  }
  parts.push(`<h1 id="hosted-ui-page-title" class="pdpp-display">${escapeHtml(title ?? "")}</h1>`);
  if (lede) {
    parts.push(`<p class="pdpp-body-lg">${escapeHtml(lede)}</p>`);
  }
  return `<section class="hosted-ui-intro">${parts.join("\n")}</section>`;
}

/**
 * Turns the Show buttons of new-password boxes on. The button is drawn `hidden`, so a browser that runs no
 * script never shows a control that does nothing; each button is bound once however many boxes a page has.
 */
const SHOW_PASSWORD_SCRIPT = `<script>
(function () {
  document.querySelectorAll("button[data-show-password]:not([data-bound])").forEach(function (button) {
    button.setAttribute("data-bound", "");
    button.hidden = false;
    button.addEventListener("click", function () {
      var input = document.getElementById(button.getAttribute("data-show-password"));
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-pressed", String(show));
    });
  });
})();
</script>`;

/**
 * A box for choosing a new password on a page the server draws: the label, the box, under it what the
 * server needs ("At least 15 characters.") and a Show control. The React pages use `NewPasswordField`
 * (apps/console), which says the same words from the same module, `@pdpp/display/new-password`.
 */
export function renderNewPasswordField({ id, name, label, required = true }: { id: string; name: string; label: string; required?: boolean }): string {
  const safeId = escapeHtml(id);
  return `<div class="hosted-ui-field">
  <label for="${safeId}">${escapeHtml(label)}</label>
  <input id="${safeId}" type="password" name="${escapeHtml(name)}" minlength="${NEW_PASSWORD_MIN_LENGTH}" autocomplete="new-password" aria-describedby="${safeId}-hint"${required ? " required" : ""} />
  <p class="hosted-ui-field-hint pdpp-caption"><span id="${safeId}-hint">${escapeHtml(NEW_PASSWORD_HINT)}</span><button type="button" data-show-password="${safeId}" aria-controls="${safeId}" aria-pressed="false" hidden>Show</button></p>
</div>
${SHOW_PASSWORD_SCRIPT}`;
}

/**
 * A semantic surface block. Use sparingly — `human` for owner/consent
 * artifacts, `protocol` for technical blocks that are genuinely protocol
 * facts, `undefined` for neutral containers.
 */
export function renderSurface({ surface, children = "", ariaLabel }: SurfaceArgs = {}): string {
  const attr = surface ? ` data-surface="${escapeHtml(surface)}"` : "";
  const label = ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : "";
  return `<section class="hosted-ui-surface"${attr}${label}>${children}</section>`;
}

/**
 * Render a <dl> of key/value facts. Values may contain markup; keys are
 * always escaped.
 */
export function renderKeyValueList(items: readonly KeyValueItem[]): string {
  const rows = items
    .filter(isRenderableKeyValueItem)
    .map((item) => {
      const dt = `<dt>${escapeHtml(item.label)}</dt>`;
      const value = item.html ? item.html : escapeHtml(String(item.value));
      const dd = `<dd>${value}</dd>`;
      return `${dt}${dd}`;
    })
    .join("");
  return `<dl class="hosted-ui-kv">${rows}</dl>`;
}

/**
 * Render a row of buttons / form submissions. Each action may specify
 * `form` (inline form with hidden fields, method and action) or `href`
 * (link styled as button).
 */
export function renderActionRow(actions: readonly Action[]): string {
  const parts = actions.map((action) => {
    if (action.href) {
      return `<a class="hosted-ui-button" data-variant="${escapeHtml(action.variant || "default")}" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`;
    }
    const method = escapeHtml(action.method || "POST");
    const actionUrl = escapeHtml(action.action || "");
    const hidden = (action.hidden || [])
      .map((f) => `<input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(f.value ?? "")}" />`)
      .join("");
    return `<form class="hosted-ui-form" method="${method}" action="${actionUrl}">${hidden}<button type="submit" class="hosted-ui-button" data-variant="${escapeHtml(action.variant || "default")}">${escapeHtml(action.label)}</button></form>`;
  });
  return `<div class="hosted-ui-actions">${parts.join("")}</div>`;
}

/**
 * Result state — approved / denied / invalid. `tone` is success | neutral | danger.
 */
export function renderResultState({ tone = "neutral", glyph, title, body, footnote }: ResultStateArgs = {}): string {
  const defaultGlyph = { danger: "×", neutral: "•", success: "✓" }[tone] || "•";
  const safeGlyph = escapeHtml(glyph ?? defaultGlyph);
  const safeTone = escapeHtml(tone);
  const safeTitle = escapeHtml(title ?? "");
  const titleMarkup = safeTitle ? `<span class="pdpp-heading">${safeTitle}</span>` : "";
  const safeBody = body ? `<p class="pdpp-body">${escapeHtml(body)}</p>` : "";
  const safeFoot = footnote ? `<p class="hosted-ui-footnote">${escapeHtml(footnote)}</p>` : "";
  return `<div class="hosted-ui-result">
  <span class="hosted-ui-result-mark" data-tone="${safeTone}" aria-hidden="true">${safeGlyph}</span>
  <div class="hosted-ui-result-body">
    ${titleMarkup}
    ${safeBody}
    ${safeFoot}
  </div>
</div>`;
}

/**
 * Generic empty / enter-code state for forms like `/device` without a code.
 * `form` is an object { action, method, fields: [{ name, label, value, autofocus, type }], submitLabel }.
 */
export function renderEmptyState({ title, body, form }: EmptyStateArgs = {}): string {
  const fields = (form?.fields || [])
    .map((f) => {
      const inputType = escapeHtml(f.type || "text");
      const autofocus = f.autofocus ? " autofocus" : "";
      const autocomplete = f.autocomplete ? ` autocomplete="${escapeHtml(f.autocomplete)}"` : "";
      const safeName = escapeHtml(f.name);
      const safeLabel = escapeHtml(f.label);
      const safeValue = escapeHtml(f.value ?? "");
      return `<div class="hosted-ui-field">
  <label for="hosted-ui-${safeName}">${safeLabel}</label>
  <input id="hosted-ui-${safeName}" name="${safeName}" value="${safeValue}" type="${inputType}"${autofocus}${autocomplete} />
</div>`;
    })
    .join("");

  const submitLabel = escapeHtml(form?.submitLabel || "Continue");
  const method = escapeHtml(form?.method || "GET");
  const action = escapeHtml(form?.action || "");
  const hidden = (form?.hidden || [])
    .map((f) => `<input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(f.value ?? "")}" />`)
    .join("");

  const bodyText = body ? `<p class="pdpp-body">${escapeHtml(body)}</p>` : "";
  const titleText = title ? `<h2 class="pdpp-heading">${escapeHtml(title)}</h2>` : "";

  return `<form class="hosted-ui-surface" method="${method}" action="${action}">
  ${titleText}
  ${bodyText}
  ${hidden}
  ${fields}
  <div class="hosted-ui-actions">
    <button type="submit" class="hosted-ui-button" data-variant="primary">${submitLabel}</button>
  </div>
</form>`;
}
