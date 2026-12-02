// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The approval page's Allow / Don't allow bar must never cover the last field.
 * Runs against the development-only 34-data-source picker
 * (`/consent?demo=picker`) on a dev console (E2E_BASE_URL).
 *
 * 390x844 is a phone with the keyboard closed; 390x420 stands in for the same
 * phone with the keyboard open (the visible area shrinks to about half).
 * At each size: focus the last field on the page, and the last control before
 * the decision buttons; assert both and both decision buttons are fully inside
 * the visible area and that nothing overlaps.
 */
import { expect, test, type Locator } from "@playwright/test";

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator): Promise<Box> {
	const b = await locator.boundingBox();
	if (!b) throw new Error("element has no box");
	return b;
}

function inside(b: Box, viewport: { width: number; height: number }): boolean {
	return b.x >= 0 && b.y >= 0 && b.x + b.width <= viewport.width && b.y + b.height <= viewport.height;
}

function overlap(a: Box, b: Box): boolean {
	return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}


for (const size of [
	{ name: "keyboard closed", width: 390, height: 844 },
	{ name: "keyboard open", width: 390, height: 420 },
]) {
	test(`approval picker: last field and both decisions stay visible, ${size.name}`, async ({ page }) => {
		await page.setViewportSize({ width: size.width, height: size.height });
		await page.goto("/consent?demo=picker");
		const allow = page.getByRole("button", { name: "Allow", exact: true });
		const deny = page.getByRole("button", { name: "Don't allow", exact: true });
		await expect(allow).toBeVisible();

		const lastInput = page.locator("input,select,textarea").filter({ visible: true }).last();

		for (const field of [lastInput, page.locator("button").filter({ hasText: /^What happens to data it has read$/ })]) {
			await field.focus();
			await field.scrollIntoViewIfNeeded();
			const f = await box(field);
			const a = await box(allow);
			const d = await box(deny);
			const viewport = { width: size.width, height: size.height };
			expect(inside(f, viewport), `field ${JSON.stringify(f)} inside ${JSON.stringify(viewport)}`).toBe(true);
			expect(inside(a, viewport), `Allow ${JSON.stringify(a)}`).toBe(true);
			expect(inside(d, viewport), `Don't allow ${JSON.stringify(d)}`).toBe(true);
			expect(overlap(f, a) || overlap(f, d), "field under a decision button").toBe(false);
			expect(overlap(a, d), "decision buttons overlap").toBe(false);
		}
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		expect(overflow, "horizontal overflow").toBeLessThanOrEqual(0);
	});
}
