// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef } from "react";

/** How far above the end of the content the view may sit and still count as at the end. */
export const FOLLOW_SLACK_PX = 24;

/**
 * While a run goes, keep the newest row in view; stop when the person scrolls up, and start again when they scroll back to the end or send again.
 *
 * The page's own scroll position decides, and the browser's resize observer says when the content grew; nothing counts time. `end` is the empty element after the last row, so the room kept below the thread does not count as content.
 */
export function useFollowNewest(running: boolean) {
	const viewport = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const end = useRef<HTMLDivElement>(null);
	const following = useRef(true);

	// Sending starts a run, and the view goes back to the newest row.
	useEffect(() => {
		if (running) {
			following.current = true;
		}
	}, [running]);

	useEffect(() => {
		const rows = content.current;
		if (!(running && rows)) {
			return;
		}
		const watch = new ResizeObserver(() => {
			const view = viewport.current;
			const last = end.current;
			if (following.current && view && last) {
				// Only ever down: a question just sent sits at the top and stays there until the answer outgrows the view.
				view.scrollTop = Math.max(
					view.scrollTop,
					last.offsetTop - view.clientHeight,
				);
			}
		});
		watch.observe(rows);
		return () => watch.disconnect();
	}, [running]);

	const onScroll = useCallback(() => {
		const view = viewport.current;
		const last = end.current;
		if (view && last) {
			following.current =
				last.offsetTop - (view.scrollTop + view.clientHeight) <=
				FOLLOW_SLACK_PX;
		}
	}, []);

	return { content, end, onScroll, viewport };
}
