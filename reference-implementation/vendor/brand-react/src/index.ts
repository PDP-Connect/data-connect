// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ink Carbon — component library index.
 *
 * Import from this barrel for all Ink Carbon primitives:
 *   import { Sheet, SheetHead, SheetTitle, Carbon, Endorse, IcButton }
 *     from "@pdpp/brand-react";
 *
 * CSS is imported per-component — no top-level CSS side-effect here.
 */

// ─── Band ─────────────────────────────────────────────────────────
export { Band, BandCell } from "./band.tsx";
export type { IcButtonProps } from "./button.tsx";
// ─── Button ───────────────────────────────────────────────────────
export { buttonVariants, IcButton } from "./button.tsx";
// ─── Carbon + Copyline ────────────────────────────────────────────
export { Carbon, Copyline } from "./carbon.tsx";
// ─── ConnectorIcon (manifest-declared brand mark or Monogram fallback) ───
export type { ConnectorIconLike } from "./connector-icon.tsx";
export { ConnectorIcon } from "./connector-icon.tsx";
// ─── CopyMono (click-to-copy protocol id) ─────────────────────────
export { CopyMono } from "./copy-mono.tsx";
// ─── DataRow + Monogram ───────────────────────────────────────────
export {
  DataRow,
  DataRowDetail,
  DataRowMeta,
  DataRowWho,
  Monogram,
} from "./data-row.tsx";
// ─── Dialog (base-ui skin — focus-trap/dismiss/portal owned by base-ui) ──
export {
  IcDialog,
  IcDialogBackdrop,
  IcDialogClose,
  IcDialogDescription,
  IcDialogPopup,
  IcDialogPortal,
  IcDialogTitle,
  IcDialogTrigger,
} from "./dialog.tsx";
// ─── Endorse (status badge — only home of state color) ────────────
export { Endorse } from "./endorse.tsx";
// ─── Tooltip and popover (anchored, non-modal explanations) ───────────────
export { IcPopover, IcPopoverClose, IcPopoverPopup, IcPopoverTrigger } from "./popover.tsx";
export type { IcInputProps } from "./input.tsx";
// ─── Input + Field ────────────────────────────────────────────────
export { IcField, IcInput } from "./input.tsx";
// ─── KV block ─────────────────────────────────────────────────────
export { KV, KVRow } from "./kv.tsx";
// ─── Record type system (pure functions) ──────────────────────────
export type {
  DeclaredFieldTypes,
  DisplayTitle,
  RecordKind,
  ResolvedFieldValue,
} from "./record-fields.ts";
export {
  displayTitle,
  findImageField,
  isImageVal,
  isLongVal,
  kindOf,
  labelFor,
  nounFor,
  prettify,
  resolveFieldValue,
} from "./record-fields.ts";
// ─── Record renderer (RecordBody — the one record renderer) ───────
export { RecordBody, RecordField } from "./record-render.tsx";
// ─── Rhythm sparkline ─────────────────────────────────────────────
export type { RhythmTick } from "./rhythm.tsx";
export { Rhythm } from "./rhythm.tsx";
// ─── Scope ───────────────────────────────────────────────────────
export { Scope } from "./scope.tsx";
// ─── Select ───────────────────────────────────────────────────────
export type { IcSelectOption, IcSelectProps } from "./select.tsx";
export { IcSelect } from "./select.tsx";
// ─── Sheet ────────────────────────────────────────────────────────
export { Sheet, SheetBody, SheetFoot, SheetHead, SheetSerial, SheetTitle } from "./sheet.tsx";
// ─── Shell frame (RecordroomShell + nav data) ─────────────────────
export type { NavGroup, NavItem } from "./shell-frame.tsx";
export { BrandMark, isNavItemActive, NAV_GROUPS, NAV_ITEMS, RecordroomShell } from "./shell-frame.tsx";
export { APPROVAL_SOURCE_STAND_IN } from "./approval-marks.ts";
export { ShellThemeProvider } from "./shell-theme.tsx";
export {
  DATACONNECT_PRODUCT_IDENTITY,
} from "./product-identity.ts";
export type { ProductIdentity } from "./product-identity.ts";
// ─── Status badge ─────────────────────────────────────────────────
export type { StatusBadgeTone } from "./status-badge.tsx";
export { StatusBadge } from "./status-badge.tsx";
// ─── Surface wrappers ─────────────────────────────────────────────
export { HumanSurface, ProtocolSurface } from "./surface.tsx";
// ─── Table ────────────────────────────────────────────────────────
export {
  Table,
  TableCell,
  TableHeader,
  TableHeaderRow,
  TableRow,
} from "./table.tsx";
// ─── Tag ──────────────────────────────────────────────────────────
export { Tag } from "./tag.tsx";
export type { TextColor, TextProps, TextSize } from "./text.tsx";
export { Text } from "./text.tsx";
export { IcTooltip, IcTooltipContent, IcTooltipTrigger } from "./tooltip.tsx";
// ─── Text (shared typographic primitive) ──────────────────────────
export { textVariants } from "./text-variants.ts";
// ─── Timestamp ────────────────────────────────────────────────────
export type {
  IcTimestampProps,
  TimestampMode,
  TimestampPrecision,
  TimestampValueKind,
} from "./timestamp.tsx";
export { IcTimestamp, parseTimestampValue } from "./timestamp.tsx";
// ─── Type system ──────────────────────────────────────────────────
export {
  Body,
  BodyLg,
  Caption,
  Display,
  DisplayMd,
  Eyebrow,
  Heading,
  Label,
  Title,
  Typed,
  TypedSm,
} from "./type.tsx";
