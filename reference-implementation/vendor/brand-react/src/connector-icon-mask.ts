// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "./connector-icon-types.ts";

/** Decide whether an SVG is safe to recolour as a text-colour mask. */
export function isSingleColorConnectorIcon(icon: ConnectorIconLike | null | undefined): boolean {
  if (icon?.kind !== "inline_svg" || typeof icon.svg !== "string") return false;
  if (/\b(?:class|style)\s*=|<style\b/i.test(icon.svg)) return false;

  const inheritedPaints: Array<{ fill: string; stroke: string }> = [];
  const colors = new Set<string>();
  const shapeTags = new Set(["path", "circle", "rect", "ellipse", "line", "polyline", "polygon"]);
  const tags = /<\s*(\/?)\s*([a-z][\w:.-]*)([^>]*?)(\/?)\s*>/gi;
  for (const [, closing, name = "", attributes = "", selfClosing] of icon.svg.matchAll(tags)) {
    if (closing) {
      inheritedPaints.pop();
      continue;
    }
    const attributePaint = (attribute: "fill" | "stroke") =>
      new RegExp(`\\b${attribute}\\s*=\\s*["']([^"']*)["']`, "i").exec(attributes)?.[1];
    const parent = inheritedPaints.at(-1);
    const resolvePaint = (attribute: "fill" | "stroke", initial: string) => {
      const paint = attributePaint(attribute)?.trim().toLowerCase();
      if (paint === "inherit" || paint === "unset") return parent?.[attribute] ?? initial;
      return paint ?? parent?.[attribute] ?? initial;
    };
    const fill = resolvePaint("fill", "black");
    const stroke = resolvePaint("stroke", "none");

    if (shapeTags.has(name.toLowerCase())) {
      for (const paint of [fill, stroke]) {
        if (!paint || paint === "none" || paint === "transparent") continue;
        if (paint.startsWith("url(") || paint.includes("gradient")) return false;
        colors.add(paint);
      }
    }

    if (!selfClosing) inheritedPaints.push({ fill, stroke });
  }
  return colors.size === 1;
}

/** A glyph with one paint and no backdrop follows the foreground in every theme. */
export function connectorIconMask(icon: ConnectorIconLike): string | undefined {
  if (icon.backgroundColor || !isSingleColorConnectorIcon(icon)) return undefined;
  return `url("data:image/svg+xml,${encodeURIComponent(icon.svg ?? "")}")`;
}
