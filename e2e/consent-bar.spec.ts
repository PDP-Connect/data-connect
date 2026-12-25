// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from "@playwright/test";
import { openHostedApprovalPicker } from "./hosted-approval-fixture.ts";

const fieldsSelector = "input,select,textarea";
const positions = [["top", 0], ["middle", 0.5], ["bottom", 1]] as const;

for (const hosted of [false, true]) {
	test.describe(hosted ? "server approval picker without scripts" : "console approval picker", () => {
		test.use({ javaScriptEnabled: !hosted });
		test.skip(!hosted && process.env.E2E_CONSOLE_MODE !== "dev",
			"the console picker is a ?demo= page, which only `next dev` serves: run with --console-dev");

		// Exercise the development-only picker at phone height and at the reduced
		// viewport height a phone can have while the keyboard is open.
		for (const size of [
			{ name: "keyboard closed", width: 390, height: 844 },
			{ name: "keyboard open", width: 390, height: 420 },
		]) {
			test(`approval picker keeps fields and decisions reachable, ${size.name}`, async ({ page }, testInfo) => {
				await page.setViewportSize({ width: size.width, height: size.height });
				if (hosted) await openHostedApprovalPicker(page);
				else await page.goto("/consent?demo=picker");

				const allow = page.getByRole("button", { name: "Allow", exact: true });
				const deny = page.getByRole("button", { name: "Don’t allow", exact: true });
				const disclosure = hosted ? null : page.getByRole("button", { name: "More about your data", exact: true });
				const inputs = page.locator(fieldsSelector).filter({ visible: true });
				const bar = page.locator(hosted ? ".hosted-ui-decision-actions" : '[data-picker-foot][data-bar="pinned"]');
				await expect(allow).toBeVisible();
				await expect(deny).toBeVisible();
				if (!hosted) {
					await page.getByRole("checkbox", { name: / · Account \d+, / }).first().check();
				}
				await expect(allow).toBeEnabled();
				// Without scripts the review page that follows asks for the tick, so this page must not show it.
				if (hosted) await expect(page.locator("[data-hosted-mcp-picker-confirm]")).toBeHidden();

				// The list's scroller is found from the last choice outside the bar: the bar has its own tick.
				const scrollport = await bar.evaluateHandle((barElement, fieldsSelector) => {
					const field = [...document.querySelectorAll(fieldsSelector)]
						.filter((element) => element.checkVisibility() && !barElement.contains(element))
						.at(-1)!;
					for (let parent = field.parentElement; parent && parent !== document.scrollingElement; parent = parent.parentElement) {
						if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) {
							return parent;
						}
					}
					return document.scrollingElement as HTMLElement;
				}, fieldsSelector);
				expect(await scrollport.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);

				const decisionButtons = [await allow.elementHandle(), await deny.elementHandle()];
				const disclosureElement = await disclosure?.elementHandle();

				// Without scripts the bar follows the end of the page (only the page script pins it), so
				// both buttons must be whole and uncovered at the end, and need not be on screen before it.
				async function check(label: string, focusedField?: Awaited<ReturnType<typeof inputs.elementHandle>>, atEnd = true) {
					const failures = await bar.evaluate((barElement, { scrollport, decisionButtons, disclosure, fieldsSelector, focusedField, barOnScreen }) => {
						type Bounds = Pick<DOMRectReadOnly, "top" | "right" | "bottom" | "left">;
						const viewport = { top: 0, left: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
						const intersection = (a: Bounds, b: Bounds) => ({
							top: Math.max(a.top, b.top),
							right: Math.min(a.right, b.right),
							bottom: Math.min(a.bottom, b.bottom),
							left: Math.max(a.left, b.left),
						});
						const hasArea = (rect: Bounds) => rect.left < rect.right && rect.top < rect.bottom;
						// Half a pixel of tolerance: layout in the page flow ends on fractions of a pixel.
						const contains = (outer: Bounds, inner: Bounds) =>
							outer.left - 0.5 <= inner.left && outer.right + 0.5 >= inner.right && outer.top - 0.5 <= inner.top && outer.bottom + 0.5 >= inner.bottom;
						const hit = (element: Element, rect: Bounds) =>
							element.contains(document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2));

						const root = document.documentElement;
						const scrollRect = scrollport.getBoundingClientRect();
						const top = scrollRect.top + scrollport.clientTop;
						const left = scrollRect.left + scrollport.clientLeft;
						const visibleScrollport = scrollport === document.scrollingElement
							? { ...viewport }
							: intersection(viewport, { top, left, bottom: top + scrollport.clientHeight, right: left + scrollport.clientWidth });
						const barRect = barElement.getBoundingClientRect();
						// A bar pinned to the window lies over the page that scrolls behind it. What a person reads and presses is
						// above it, so a focused field must be whole there; one still scrolled behind it is not yet in view.
						if (barElement.getAttribute("data-bar") === "pinned" && scrollport === document.scrollingElement) {
							visibleScrollport.bottom = Math.min(visibleScrollport.bottom, barRect.top);
						}
						const failures: string[] = [];
						if (barOnScreen && !contains(viewport, barRect)) failures.push("decision bar is outside the viewport");
						if (root.scrollWidth > root.clientWidth) failures.push("document overflows horizontally");
						if (scrollport.scrollWidth > scrollport.clientWidth) failures.push("scrollport overflows horizontally");

						for (const button of barOnScreen ? decisionButtons : []) {
							const rect = button.getBoundingClientRect();
							if (!contains(viewport, rect) || !hit(button, rect)) failures.push(`${button.textContent?.trim()} is clipped or covered`);
						}
						if (hasArea(intersection(decisionButtons[0]!.getBoundingClientRect(), decisionButtons[1]!.getBoundingClientRect()))) {
							failures.push("the decision buttons overlap");
						}

						const fields = [...document.querySelectorAll(fieldsSelector), ...(disclosure ? [disclosure] : [])];
						for (const [index, field] of fields.entries()) {
							// The bar's own tick is part of the bar, not something under it.
							if (!field.checkVisibility() || barElement.contains(field)) continue;
							const rect = field.getBoundingClientRect();
							const visible = intersection(rect, visibleScrollport);
							const name = `field ${index + 1} (${field.getAttribute("aria-label") ?? field.getAttribute("type") ?? field.tagName})`;
							if (field === focusedField && !contains(visibleScrollport, rect)) failures.push(`${name} is clipped after scrolling into view`);
							if (!hasArea(visible)) continue;
							if (hasArea(intersection(visible, barRect))) failures.push(`${name} is under the decision bar`);
							if (!hit(field, visible)) failures.push(`${name} cannot be reached at its visible center`);
						}
						return failures;
					}, { scrollport, decisionButtons, disclosure: disclosureElement, fieldsSelector, focusedField, barOnScreen: !hosted || atEnd });
					expect.soft(failures, label).toEqual([]);
				}

				for (const [name, fraction] of positions) {
					const scrollError = await scrollport.evaluate((element, fraction) => {
						const top = (element.scrollHeight - element.clientHeight) * fraction;
						element.scrollTo({ top, behavior: "instant" });
						return Math.abs(element.scrollTop - top);
					}, fraction);
					expect(scrollError, `scrollport reached ${name}`).toBeLessThanOrEqual(1);
					await check(name, undefined, name === "bottom");
					const screenshot = testInfo.outputPath(`${name}.png`);
					await page.screenshot({ path: screenshot });
					await testInfo.attach(name, { path: screenshot, contentType: "image/png" });
				}
				for (const [index, field] of [...await inputs.all(), ...(disclosure ? [disclosure] : [])].entries()) {
					if (!(await field.isEnabled())) continue;
					await field.focus();
					await field.scrollIntoViewIfNeeded();
					await check(`after focusing and scrolling control ${index + 1} into view`, await field.elementHandle(), false);
				}
				if (disclosure) {
					const technical = page.getByRole("button", { name: "Technical details", exact: true });
					// Technical details end the page, then the foot's length control and its buttons, refusal first as they are drawn.
					const lastChoice = await bar.evaluateHandle((barElement, fieldsSelector) => [...document.querySelectorAll(fieldsSelector)]
						.filter((element) => element.checkVisibility() && !barElement.contains(element))
						.at(-1)!, fieldsSelector);
					const landmarks = [lastChoice, await technical.elementHandle(), await inputs.last().elementHandle(), decisionButtons[1], decisionButtons[0]];
					const order: number[] = [];
					const tabBudget = await page.locator("a,button,input,select,textarea,summary,[tabindex]").count();
					await inputs.first().focus();
					for (let tab = 0; tab < tabBudget; tab++) {
						await page.keyboard.press("Tab");
						const landmark = await page.evaluate((elements) => elements.indexOf(document.activeElement as HTMLElement), landmarks);
						if (landmark !== -1) order.push(landmark);
						if (landmark === landmarks.length - 1) break;
					}
					expect.soft(order, "tab order: last choice, Technical details, the length, Don’t allow, Allow").toEqual([0, 1, 2, 3, 4]);
				}
			});
		}
	});
}
