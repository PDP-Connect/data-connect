// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectorIcon, type ConnectorIconLike } from "@pdpp/brand-react";
import { connectorIconMask } from "@pdpp/brand-react/connector-icon-mask";
import { createElement, type CSSProperties, type ReactNode } from "react";
import { connectorMarkLetter, LETTER_TILE_KIND, resolveConnectorIcon, resolveSourceIcon } from "../lib/resolve-connector-icon.ts";
import "./connector-mark.css";

export { isSingleColorConnectorIcon } from "@pdpp/brand-react/connector-icon-mask";

const TEXT_SPACING_CLASSES = { after: "mr-2", around: "mx-1" } as const;

/** One connector identity mark for every console surface. */
export function ConnectorMark({
  spacing,
  connectorId,
  sourceId,
  icon,
  name,
  fallback,
  tileSize,
}: {
  /** Space between this mark and adjacent inline text; geometry belongs to the renderer. */
  spacing?: keyof typeof TEXT_SPACING_CLASSES;
  icon?: ConnectorIconLike | null;
  name: string;
  fallback?: ReactNode;
  tileSize?: "subject" | "list";
} & ({ connectorId: string; sourceId?: never } | { sourceId: string; connectorId?: never })) {
  const finish = tileSize ?? (spacing ? undefined : "list");
  const className = [spacing ? TEXT_SPACING_CLASSES[spacing] : undefined, finish ? `pdpp-connector-icon--${finish}` : undefined].filter(Boolean).join(" ");
  const resolvedIcon = sourceId === undefined ? resolveConnectorIcon(connectorId, icon) : resolveSourceIcon(sourceId, icon);
  if (!resolvedIcon && fallback !== undefined) return fallback;
  if (!resolvedIcon || resolvedIcon.kind === LETTER_TILE_KIND) {
    return createElement("span", {
      "aria-hidden": true,
      className: ["pdpp-connector-icon", "pdpp-connector-icon--letter", "rr-console-letter-tile", className].filter(Boolean).join(" "),
      style: resolvedIcon?.backgroundColor
        ? { "--connector-letter-brand": resolvedIcon.backgroundColor } as CSSProperties
        : undefined,
    }, createElement("span", { className: "pdpp-monogram", style: { backgroundColor: "transparent", color: "inherit" } },
      connectorMarkLetter(name).toLocaleUpperCase()));
  }
  const mask = connectorIconMask(resolvedIcon);
  if (mask) {
    return createElement("span", {
      "aria-hidden": true,
      className: ["pdpp-connector-icon", "bg-foreground", className]
        .filter(Boolean)
        .join(" "),
      style: {
        maskImage: mask,
        maskPosition: "center",
        maskRepeat: "no-repeat",
        maskSize: "60% 60%",
        WebkitMaskImage: mask,
        WebkitMaskPosition: "center",
        WebkitMaskRepeat: "no-repeat",
        WebkitMaskSize: "60% 60%",
      } as CSSProperties,
    });
  }
  return createElement(ConnectorIcon, {
    className: className || undefined,
    icon: resolvedIcon,
    name,
  });
}
