// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import marks from "./assistant-icons.json" with { type: "json" };

// The three assistant marks are copied from the prior in-tree sanitized corpus.
// They are assistant presentation data, not looked up by connector identity.

export const chatGptMark: ConnectorIconLike = marks.chatGptMark as ConnectorIconLike;
export const claudeMark: ConnectorIconLike = marks.claudeMark as ConnectorIconLike;
export const claudeCodeMark: ConnectorIconLike = marks.claudeCodeMark as ConnectorIconLike;
