// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
// The marks themselves are data (client-marks.json), as the app keeps its own source marks.
import marks from "./client-marks.json" with { type: "json" };

type ClientMark = { readonly connectorId: string } | { readonly icon: ConnectorIconLike };

const icons = marks as unknown as Readonly<Record<keyof typeof marks, ConnectorIconLike>>;

export const CLIENT_MARKS = {
  "ChatGPT": { connectorId: "chatgpt" },
  "Claude": { connectorId: "claude-code" },
  "Perplexity": { connectorId: "perplexity" },
  "Claude Code": { connectorId: "claude-code" },
  "Codex": { connectorId: "codex" },
  "Antigravity": { icon: icons.AntigravityIcon },
  "Gemini": { icon: icons.GeminiIcon },
  "Mistral Vibe": { icon: icons.MistralVibeIcon },
  "Cursor": { icon: icons.CursorIcon },
  "Gemini CLI": { icon: icons.GeminiIcon },
  "LM Studio": { icon: icons.LMStudioIcon },
  "AnythingLLM": { icon: icons.AnythingLLMIcon },
} as const satisfies Readonly<Record<string, ClientMark>>;

export const CLIENT_PICTURES = {
  "Open WebUI": { src: "/clients/open-webui.png", background: "light" },
  "LibreChat": { src: "/clients/librechat.png", background: "none" },
  "Proton Lumo": { src: "/clients/proton-lumo.png", background: "light" },
  "Maple AI": { src: "/clients/maple-ai.png", background: "none", ink: true },
} as const satisfies Readonly<Record<string, { readonly src: string; readonly background: "light" | "dark" | "none"; /** One colour, so it turns light at night. */ readonly ink?: boolean }>>;

/** Apps with no official mark the page may show, and why. Empty today. */
export const MISSING: readonly { readonly app: string; readonly reason: string }[] = [];
