// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount, joinList } from "@pdpp/display/plain-words";

export function summarizeSettingList(key: string, values: readonly unknown[], language = "en-US"): string {
  if (values.length === 0) return "None selected";
  const noun = /channels?/iu.test(key) ? "channels" : "items";
  const named = values.every((value) => typeof value === "string" && /^[a-z][a-z -]{1,39}$/iu.test(value));
  if (!named) return `${values.length} ${noun}`;
  const names = values as readonly string[];
  return names.length > 5 ? `${formatCount(names.length, language)} ${noun}: ${joinList([...names.slice(0, 3), "more"], language)}` : joinList(names, language);
}
