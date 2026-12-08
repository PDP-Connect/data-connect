// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { joinList } from "@pdpp/display/plain-words";
import { assistantInstructions } from "./assistant-instructions.ts";
import { addressReach, type AddressKind } from "./remote-access.ts";
export const assistants = assistantInstructions.map((item, index) => ({
  ...item,
  id: ["chatgpt", "claude", "claude-code", "other"][index]!,
  icon: ["chatgpt", "anthropic", "claude-code", "other"][index]!,
  url: ["https://chatgpt.com", "https://claude.ai", "https://code.claude.com", null][index],
  runsOn: (["internet", "internet", "this-computer", "this-computer"] as const)[index] ?? "internet",
}));
export function selectedAssistant(id?: string) {
  return assistants.find((app) => app.id === id);
}
export function namedAssistantName(assistant: ReturnType<typeof selectedAssistant>) {
  return assistant?.id === "other" ? undefined : assistant?.name;
}
/** The assistant as it reads inside a sentence: "Another app" is a picker label, so a sentence says "your app". */
export function inlineAssistantName(assistant: NonNullable<ReturnType<typeof selectedAssistant>>) {
  return namedAssistantName(assistant) ?? "your app";
}

export function assistantNeedsAddress(id: string, origin: string) {
  return assistantNeedsAddressKind(id, addressReach(origin).kind);
}

export function assistantNeedsAddressKind(id: string, reach: AddressKind) {
  return reach === "unusable" || (selectedAssistant(id)?.runsOn === "internet" && reach !== "public");
}

const localNames = assistants.filter((app) => app.runsOn === "this-computer").map((app) => namedAssistantName(app) ?? "other apps");

export const localAssistantNames = localAssistantNamesFor("en-US");

export function localAssistantNamesFor(language: string): string {
  return joinList(localNames, language);
}
