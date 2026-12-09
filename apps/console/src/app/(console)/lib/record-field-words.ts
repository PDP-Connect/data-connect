// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { connectionDisplayName } from "./connection-display-name.ts";
import { midSentenceKind } from "./source-record-label.ts";

/** A manifest property's own `title`, when it declares one; the record page labels a field with it. */
export function manifestFieldLabels(
  stream: { schema?: { properties?: Record<string, unknown> } } | null | undefined,
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [name, property] of Object.entries(stream?.schema?.properties ?? {})) {
    const title = property && typeof property === "object" ? (property as { title?: unknown }).title : undefined;
    if (typeof title === "string" && title.trim()) labels[name] = title.trim();
  }
  return labels;
}

/**
 * "Your owned games" -> "Browse all owned games →": the link names the kind it opens, in the source's own spelling
 * ("Chase transactions" keeps its capital). A service connected more than once says which connection it opens:
 * "Browse all Chase transactions in Chase - Joint →".
 */
export function browseKindLinkText(kindLabel: string, source?: { line: string; serviceName: string } | null): string {
  const kind = midSentenceKind(kindLabel, source ? { displayName: source.serviceName } : undefined);
  if (!kind) return "Browse all →";
  const which = source && source.line !== connectionDisplayName(null, source.serviceName, null) ? ` in ${source.line}` : "";
  return `Browse all ${kind}${which} →`;
}
