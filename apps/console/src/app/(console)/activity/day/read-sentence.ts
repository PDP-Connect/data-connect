// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatCount } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../../history/day-cut.ts";
import { humanizeFieldLabel } from "@pdpp/display";
import type { AppReadEntry } from "../../lib/ref-client.ts";
const YOUR_PREFIX = /^your /;
const IES_SUFFIX = /ies$/;
const S_SUFFIX = /s$/;
export function readSentence(read: AppReadEntry, source: string | null, kindLabel?: string, language = DEFAULT_LANGUAGE): string {
  const kind = kindLabel ?? (read.record_kind ? humanizeFieldLabel(read.record_kind).toLowerCase() : "records");
  const from = source ? ` from ${source}` : "";
  const results = read.records === null ? "" : ` · ${formatCount(read.records, language)} results`;
  switch (read.shape) {
    case "schema": return "Asked what it may read";
    case "stream_list": return "Listed the types of data it may read";
    case "connector_list": return "Listed the data sources it may read";
    case "stream_metadata": return `Asked about ${kind}${from}`;
    case "record_list": return `Listed ${read.records === null ? "" : `${formatCount(read.records, language)} `}${kind}${from}`;
    case "record_detail": return `Opened one record${read.record_kind ? ` in ${kind}` : ""}${from}`;
    case "field_window": {
      const singular = kind.toLowerCase().replace(YOUR_PREFIX, "").replace(IES_SUFFIX, "y").replace(S_SUFFIX, "");
      return `Read part of one ${singular}${from}`;
    }
    case "search": case "search_hybrid": case "search_semantic": return `Searched ${source ? `your ${source} data` : "across your data sources"}${results}`;
    case "stream_aggregate": {
      const action = read.metric === "count_distinct" ? "Counted distinct values in" : read.metric === "sum" ? "Added up" : read.metric === "min" ? "Found the smallest value in" : read.metric === "max" ? "Found the largest value in" : "Counted";
      return `${action} ${source ? `${source} ` : ""}${kind}`;
    }
    default: return `Read your data${from}`;
  }
}
export function refusalReason(code: string | null): string | null {
  if (["grant_revoked","grant_invalid","grant_expired"].includes(code ?? "")) { return "Its permission has ended or is no longer valid."; }
  if (code === "fresh_consent_required") { return "Its access has ended. Connect the app again to give it new access."; }
  if (["field_not_granted","grant_stream_not_allowed"].includes(code ?? "")) { return "Its permission does not cover this data."; }
  if (code === "invalid_request") { return "The app’s request could not be understood."; }
  if (["stream_not_declared","connection_not_found","unknown_field","not_found"].includes(code ?? "")) { return "The app asked for something that could not be found."; }
  return null;
}
