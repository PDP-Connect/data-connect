// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { approvalConfirmation, approvalLabels } from "@pdpp/display";
import { chatGptMark, claudeCodeMark, claudeMark } from "./assistant-icons.ts";

interface AssistantPresentation {
  readonly id: string;
  readonly name: string;
  /** What a sentence calls it, where that is not `name`. */
  readonly inSentence?: string;
  readonly icon: ConnectorIconLike | null;
  readonly url: string | null;
  /** "unknown": the person did not say which app it is, so the page cannot say where it runs. */
  readonly runsOn: "internet" | "this-computer" | "unknown";
  readonly checkedAt: string;
  readonly help: string | null;
  readonly steps: readonly string[];
  /** One line of small text under the steps. */
  readonly note?: string;
  readonly commandForAddress?: (address: string) => string;
  /** A documented link that opens the assistant with this address filled in. The person still checks it and adds it. */
  readonly addLinkForAddress?: (address: string) => string;
  /** Who that link is for, said beside it. */
  readonly addLinkNote?: string;
  /**
   * An app on this computer that is added with a file, DataConnect.mcpb, and not with an address. It is offered only
   * where the person opened DataConnect on the computer it runs on: `get` is where to get the app.
   */
  readonly addsWithFile?: { readonly get: string };
}

export const ASSISTANT_SERVER_NAME = "dataconnect";

/** Menu names checked against the linked first-party help on the stated date. */
export const assistantInstructions: readonly AssistantPresentation[] = [
  {
    name: "ChatGPT",
    id: "chatgpt",
    icon: chatGptMark,
    runsOn: "internet",
    url: "https://chatgpt.com/plugins",
    checkedAt: "2026-12-24",
    help: "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
    steps: [
      "Open ChatGPT’s “Plugins” page, press “Add”, then choose “Add custom MCP server”.",
      "Type a name. Under “Connection”, keep “Server URL” and paste the address above. Leave “Authentication” on “OAuth”. Tick “I understand and want to continue”, then choose “Create as a plugin”. This can take up to a minute.",
      `ChatGPT then shows “Continue to” and the name you typed. Press it. DataConnect opens in your browser: sign in if it asks, choose what ChatGPT may read, tick “${approvalConfirmation}”, then press “${approvalLabels.allow}”.`,
      "In a new chat, use @ to choose it.",
    ],
    note: "If your ChatGPT does not show these names, see ChatGPT’s help.",
  },
  {
    // The program in the file gives itself this name too (claude-extension/dataconnect.mjs), so Apps and this row agree.
    name: "Claude desktop app",
    id: "claude-desktop",
    inSentence: "Claude",
    icon: claudeMark,
    runsOn: "this-computer",
    url: null,
    checkedAt: "2026-12-25",
    addsWithFile: { get: "https://claude.com/download" },
    help: "https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop",
    steps: [],
  },
  {
    name: "Claude",
    id: "claude",
    icon: claudeMark,
    runsOn: "internet",
    url: "https://claude.ai/customize/connectors",
    checkedAt: "2026-12-24",
    addLinkForAddress: claudeAddLink,
    addLinkNote: "If an organization manages your Claude, its owner has to add DataConnect first.",
    help: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    steps: [
      "Open “Customize”, then “Connectors”. Press “Add”, then “Add custom connector”.",
      "Paste the address above and press “Continue”. Check the name and the sign-in choice, then press “Add”.",
      `Press “Connect”. DataConnect opens in your browser: sign in if it asks, choose what Claude may read, tick “${approvalConfirmation}”, then press “${approvalLabels.allow}”.`,
      "In a chat, press “+”, then “Connectors”, to turn it on. In the Claude app on your phone, sign in with the same account to use it there.",
    ],
  },
  {
    name: "Claude Code",
    id: "claude-code",
    icon: claudeCodeMark,
    runsOn: "this-computer",
    url: "https://code.claude.com",
    commandForAddress: claudeCodeCommand,
    checkedAt: "2026-12-24",
    help: "https://code.claude.com/docs/en/mcp",
    steps: ["Run the command below in your terminal, then open Claude Code and use “/mcp” to sign in. It then works in every folder."],
  },
  {
    name: "Codex",
    id: "codex",
    icon: null,
    runsOn: "this-computer",
    url: null,
    commandForAddress: codexCommand,
    checkedAt: "2026-12-24",
    help: "https://learn.chatgpt.com/docs/extend/mcp?surface=cli",
    steps: [
      "Run the command below in your terminal.",
      `Then run “codex mcp login ${ASSISTANT_SERVER_NAME}”. DataConnect opens in your browser: sign in if it asks, choose what Codex may read, tick “${approvalConfirmation}”, then press “${approvalLabels.allow}”.`,
    ],
  },
  {
    name: "Another app",
    id: "other",
    icon: null,
    runsOn: "unknown",
    url: null,
    checkedAt: "2026-11-25",
    help: null,
    steps: ["Give your app the address above. Follow its help page to add a remote server."],
  },
];

/** The assistants a person can add from where they are: one that is added with a file only on DataConnect's own computer. */
export function offeredAssistants(openedHere: boolean) {
  return assistantInstructions.filter((app) => openedHere || !app.addsWithFile);
}

function shellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Without a scope Claude Code adds the server to the current folder only; `user` adds it for every folder. */
export function claudeCodeCommand(address: string, clientId?: string): string {
  const clientOption = clientId === undefined ? "" : ` --client-id ${shellArgument(clientId)}`;
  return `claude mcp add --transport http --scope user${clientOption} ${shellArgument(ASSISTANT_SERVER_NAME)} ${shellArgument(address)}`;
}

export function codexCommand(address: string, clientId?: string): string {
  const url = shellArgument(address);
  const command = `codex mcp add ${shellArgument(ASSISTANT_SERVER_NAME)} --url ${url}`;
  return clientId === undefined ? command : `${command} --oauth-resource ${url} --oauth-client-id ${shellArgument(clientId)}`;
}

/** https://claude.com/docs/connectors/building/directory-vs-custom, "Custom connector install link". */
function claudeAddLink(address: string): string {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=DataConnect&connectorUrl=${encodeURIComponent(address)}`;
}
