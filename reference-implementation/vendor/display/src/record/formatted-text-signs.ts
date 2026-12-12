// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[^`~]*$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const HEADING = /^ {0,3}#{1,6}[ \t]+(?=\S)/u;
const BOLD = /(?<![\\*])\*\*(?=\S)([^*\r\n]*?\S|[^\s*])\*\*(?!\*)/u;
const WEB_LINK = /(?<![\\!])\[([^[\]\r\n]{1,1024})\]\(https?:\/\/[^\s()]{1,2048}\)/u;
const INLINE_CODE = /(?<![\\`])`([^`\r\n]+)`(?!`)/gu;

function matchingFence(lines: readonly string[], start: number, open: string): number {
  for (let end = start + 1; end < lines.length; end++) {
    const close = FENCE_CLOSE.exec(lines[end] ?? "")?.[1];
    if (close !== undefined && close[0] === open[0] && close.length >= open.length) return end;
  }
  return -1;
}

/** Strong formatting signs only; this is not a parser or a sanitizer. */
export function formattedTextSigns(text: string): boolean {
  const lines = text.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const fence = FENCE_OPEN.exec(line)?.[1];
    if (fence) return matchingFence(lines, index, fence) >= 0;
    if (HEADING.test(line) || BOLD.test(line) || WEB_LINK.test(line)) return true;
  }
  return false;
}

export function recordTextMediaType(schema: unknown): unknown {
  return schema && typeof schema === "object" && "contentMediaType" in schema ? schema.contentMediaType : undefined;
}

/** A declared media type without its parameters, in lower case ("Text/Plain; charset=utf-8" -> "text/plain"). */
export function mediaTypeEssence(contentMediaType: unknown): string | undefined {
  return typeof contentMediaType === "string" ? contentMediaType.split(";", 1)[0]?.trim().toLowerCase() : undefined;
}

/** Any declared media type wins; only an absent declaration permits inference. */
export function formattedRecordText(text: string, contentMediaType?: unknown): boolean {
  if (contentMediaType === undefined || contentMediaType === null) return formattedTextSigns(text);
  return mediaTypeEssence(contentMediaType) === "text/markdown";
}

const BOLD_MARKS = new RegExp(BOLD.source, "gu");
const WEB_LINK_MARKS = new RegExp(WEB_LINK.source, "gu");

/** Compact preview projection: keep the text of common Markdown constructs, never render it here. */
export function formattedRecordExcerpt(text: string, contentMediaType?: unknown): string {
  if (!formattedRecordText(text, contentMediaType)) return text;
  const lines = text.split(/\r?\n/u);
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const fence = FENCE_OPEN.exec(line)?.[1];
    if (fence) {
      const end = matchingFence(lines, index, fence);
      if (end < 0) {
        for (; index < lines.length; index++) out.push(lines[index] ?? "");
        break;
      }
      for (let body = index + 1; body < end; body++) out.push(lines[body] ?? "");
      index = end;
    } else {
      out.push(line.replace(HEADING, "").replace(BOLD_MARKS, "$1").replace(WEB_LINK_MARKS, "$1").replace(INLINE_CODE, "$1"));
    }
  }
  return out.join("\n");
}
