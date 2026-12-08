// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function sendsAtOrAfterRemoval<T extends { subject_id: string; attempted_at: string }>(
	sends: T[], subject: string | undefined, removedAt: number | null,
): T[] {
	return removedAt === null ? [] : sends.filter((send) =>
		send.subject_id === subject && Date.parse(send.attempted_at) >= removedAt * 1000,
	);
}
