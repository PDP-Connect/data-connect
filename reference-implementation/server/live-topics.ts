// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Topics on the owner live-invalidation channel (`routes/owner-live.ts`).
 * The console imports this list, so a topic it subscribes to must exist
 * here, and `registerDefaultLiveTopics` must give each one a revision.
 * No imports: the console loads this from client components.
 */
export const LIVE_TOPICS = ["app-reads", "desktop.autostart", "desktop.app-config", "remote-access"] as const

export type LiveTopic = (typeof LIVE_TOPICS)[number]

/**
 * The topics that back install-wide admin pages (desktop settings, remote access). A person who is
 * not an admin never receives them: their revisions move when an admin changes the host, which would
 * tell a member when another person is active. `app-reads` is each person's own and goes to them alone.
 */
export const ADMIN_LIVE_TOPICS: readonly LiveTopic[] = ["desktop.autostart", "desktop.app-config", "remote-access"]

/** `revisions` without the install-wide admin topics, for a reader who is not an admin. */
export function withoutAdminTopics(revisions: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(revisions).filter(([topic]) => !ADMIN_LIVE_TOPICS.includes(topic as LiveTopic)))
}
