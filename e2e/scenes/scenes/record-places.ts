// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene, done, record } from "../scene-types.ts"

/** Invented mail, using the shipped declarations without adding display tags. */
export const recordPlaceScenes = [defineScene({
  id: "records-gmail-parts",
  title: "Mail: the mixed feed, a message, and explicitly chosen bodies",
  steps: [{ connect: "gmail", as: "mail", first: { messages: [
    record("messages", "mail-1", { id: "mail-1", thread_id: "thread-1", received_at: "2026-11-28T12:00:00Z", subject: "Saturday lunch", from: "alex@example.com" }),
    record("message_bodies", "body-1", { id: "body-1", message_id: "mail-1", body_text: "Meet at the bakery at noon. Bring your walking shoes for the park afterwards.", charset: "UTF-8", body_source: "text_plain" }),
    record("attachments", "attachment-1", { id: "attachment-1", message_id: "mail-1", part_index: 0, message_received_at: "2026-11-28T12:00:00Z", hydration_status: "deferred", filename: "Lunch menu.pdf" }),
    record("labels", "Weekend", { name: "Weekend" }),
    done(4),
  ] } }],
  pages: [
    { path: "/explore", name: "mixed-feed", expect: "Saturday lunch" },
    { path: "/data-sources/{conn:mail}/messages/mail-1", name: "message", expect: "Saturday lunch" },
    { path: "/explore?connection={conn:mail}&stream=message_bodies", name: "chosen-bodies", expect: "Meet at the bakery" },
  ],
})] as const
