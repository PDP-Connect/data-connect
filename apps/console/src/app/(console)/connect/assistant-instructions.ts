// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { approvalLabels } from "@pdpp/display";
import { chatGptMark, claudeCodeMark, claudeMark } from "./assistant-icons.ts";

interface AssistantPresentation {
  readonly id: string;
  readonly name: string;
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
}

/** Menu names checked against the linked first-party help on the stated date. */
export const assistantInstructions: readonly AssistantPresentation[] = [
  {
    name: "ChatGPT",
    id: "chatgpt",
    icon: chatGptMark,
    runsOn: "internet",
    url: "https://chatgpt.com/plugins",
    checkedAt: "2026-11-26",
    help: "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
    steps: [
      "Open ChatGPT’s “Plugins” page, press “Add”, then choose “Add custom MCP server”.",
      "Type a name. Under “Connection”, keep “Server URL” and paste the address above. Leave “Authentication” on “OAuth”. Tick “I understand and want to continue”, then choose “Create as a plugin”. This can take up to a minute.",
      `ChatGPT then shows “Continue to” and the name you typed. Press it. DataConnect opens in your browser: sign in if it asks, choose what ChatGPT may read, then press “${approvalLabels.allow}”.`,
      "In a new chat, use @ to choose it.",
    ],
    note: "ChatGPT’s menus differ by plan. If yours does not show these names, see ChatGPT’s help.",
  },
  {
    name: "Claude",
    id: "claude",
    icon: claudeMark,
    runsOn: "internet",
    url: "https://claude.ai",
    checkedAt: "2026-11-26",
    help: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    steps: [
      "Open “Customize”, then “Connectors”, then “Add custom connector”.",
      "Give it a name and paste the address above. Review its sign-in choice, add it and connect.",
      "In a chat, press “+”, then “Connectors”, to turn it on.",
    ],
  },
  {
    name: "Claude Code",
    id: "claude-code",
    icon: claudeCodeMark,
    runsOn: "this-computer",
    url: "https://code.claude.com",
    commandForAddress: claudeCodeCommand,
    checkedAt: "2026-11-25",
    help: "https://code.claude.com/docs/en/mcp",
    steps: ["Run the command below in your terminal, then open Claude Code and use “/mcp” to sign in."],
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

function shellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export const ASSISTANT_SERVER_NAME = "dataconnect";

export function claudeCodeCommand(address: string, clientId?: string): string {
  const clientOption = clientId === undefined ? "" : ` --client-id ${shellArgument(clientId)}`;
  return `claude mcp add --transport http${clientOption} ${shellArgument(ASSISTANT_SERVER_NAME)} ${shellArgument(address)}`;
}

export function codexCommand(address: string, clientId?: string): string {
  const url = shellArgument(address);
  const command = `codex mcp add ${shellArgument(ASSISTANT_SERVER_NAME)} --url ${url}`;
  return clientId === undefined ? command : `${command} --oauth-resource ${url} --oauth-client-id ${shellArgument(clientId)}`;
}
