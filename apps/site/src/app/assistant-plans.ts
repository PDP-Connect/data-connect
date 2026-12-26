// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which plans of ChatGPT and Claude can add DataConnect, said before any setup. Only what the maker's own help page states, read on CHECKED_AT; where it
// says nothing, the page says that. Read both pages again before changing a word here, and set the date.
//
// Claude: "Custom connectors using remote MCP are available on Claude, Cowork, and Claude Desktop for users on Free, Pro, Max, Ultra, Team, and Enterprise plans."
// "Free users are limited to one custom connector." On Team, owners add one for the organization; on Enterprise, owners or a role that allows it.
// ChatGPT: custom MCP servers are for Business and Enterprise/Edu workspaces, on ChatGPT on the web; admins and owners, or members they allow, add one.
// The page does not name Free, Go, Plus or Pro. OpenAI's pricing page lists a developer mode for Plus and Pro, so the two do not settle it.

export const CHECKED_AT = "2026-12-24";

export interface AssistantPlans {
  readonly name: string;
  /** Who can use it, in one line. */
  readonly works: string;
  readonly more: string;
  readonly help?: string;
}

export const ASSISTANT_PLANS: readonly AssistantPlans[] = [
  {
    help: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    more: "On Free you can add only one server of your own. On Team and Enterprise an owner may have to add it. Claude needs a public address for your DataConnect. The app can get one on a Mac or Linux, not on Windows yet.",
    name: "Claude",
    works: "Free, Pro, Max, Ultra, Team and Enterprise plans.",
  },
  {
    help: "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
    more: "We have not yet tested the full setup with ChatGPT. Use it on the web. An admin or owner may have to add it. ChatGPT needs a public address for your DataConnect. The app can get one on a Mac or Linux, not on Windows yet. OpenAI’s help page does not name Free, Go, Plus or Pro. On those, open Plugins in ChatGPT first. If you do not see “Add custom MCP server”, use another assistant.",
    name: "ChatGPT",
    works: "Business, Enterprise and Edu plans.",
  },
  {
    more: "They connect to DataConnect directly. No public address is needed.",
    name: "Claude Code and Codex",
    works: "On the same computer as DataConnect.",
  },
];
