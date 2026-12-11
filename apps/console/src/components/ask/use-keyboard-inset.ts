// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

/**
 * Height of the on-screen keyboard where the browser overlays it instead of
 * resizing the page (Chrome on Android by default, Safari on iPhone). Zero
 * where the page already resizes, so the composer always sits just above it.
 */
export function useKeyboardInset(): number {
	const [inset, setInset] = useState(0);
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) {
			return;
		}
		const update = () =>
			setInset(
				Math.max(
					0,
					Math.round(window.innerHeight - viewport.height - viewport.offsetTop),
				),
			);
		update();
		viewport.addEventListener("resize", update);
		viewport.addEventListener("scroll", update);
		return () => {
			viewport.removeEventListener("resize", update);
			viewport.removeEventListener("scroll", update);
		};
	}, []);
	return inset;
}
