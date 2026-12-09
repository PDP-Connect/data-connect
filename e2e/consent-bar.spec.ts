// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from "@playwright/test";
import { openHostedApprovalPicker } from "./hosted-approval-fixture.ts";

const fieldsSelector = "input,select,textarea";
const positions = [["top", 0], ["middle", 0.5], ["bottom", 1]] as const;

for (const hosted of [false, true]) {
	test.describe(hosted ? "server approval picker without scripts" : "console approval picker", () => {
		test.use({ javaScriptEnabled: !hosted });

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
				const disclosure = hosted ? null : page.getByRole("button", { name: "What happens to data it has read", exact: true });
				const inputs = page.locator(fieldsSelector).filter({ visible: true });
				const bar = page.locator(hosted ? ".hosted-ui-decision-actions" : ".rr-g-page__submit[data-sticky]");
				await expect(allow).toBeVisible();
				await expect(deny).toBeVisible();
				if (!hosted) {
					await page.getByRole("checkbox", { name: /^Share data from / }).first().check();
					await page.getByRole("checkbox", { name: "This is what I want to share." }).check();
				}
				await expect(allow).toBeEnabled();

				const scrollport = await inputs.last().evaluateHandle((field) => {
					for (let parent = field.parentElement; parent && parent !== document.scrollingElement; parent = parent.parentElement) {
						if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) {
							return parent;
						}
					}
					return document.scrollingElement as HTMLElement;
				});
				expect(await scrollport.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);

				const decisionButtons = [await allow.elementHandle(), await deny.elementHandle()];
				const disclosureElement = await disclosure?.elementHandle();

				async function check(label: string, focusedField?: Awaited<ReturnType<typeof inputs.elementHandle>>) {
					const failures = await bar.evaluate((barElement, { scrollport, decisionButtons, disclosure, fieldsSelector, focusedField }) => {
						type Bounds = Pick<DOMRectReadOnly, "top" | "right" | "bottom" | "left">;
						const viewport = { top: 0, left: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
						const intersection = (a: Bounds, b: Bounds) => ({
							top: Math.max(a.top, b.top),
							right: Math.min(a.right, b.right),
							bottom: Math.min(a.bottom, b.bottom),
							left: Math.max(a.left, b.left),
						});
						const hasArea = (rect: Bounds) => rect.left < rect.right && rect.top < rect.bottom;
						const contains = (outer: Bounds, inner: Bounds) =>
							outer.left <= inner.left && outer.right >= inner.right && outer.top <= inner.top && outer.bottom >= inner.bottom;
						const hit = (element: Element, rect: Bounds) =>
							element.contains(document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2));

						const root = document.documentElement;
						const scrollRect = scrollport.getBoundingClientRect();
						const top = scrollRect.top + scrollport.clientTop;
						const left = scrollRect.left + scrollport.clientLeft;
						const visibleScrollport = scrollport === document.scrollingElement
							? viewport
							: intersection(viewport, { top, left, bottom: top + scrollport.clientHeight, right: left + scrollport.clientWidth });
						const barRect = barElement.getBoundingClientRect();
						const failures: string[] = [];
						if (!contains(viewport, barRect)) failures.push("decision bar is outside the viewport");
						if (root.scrollWidth > root.clientWidth) failures.push("document overflows horizontally");
						if (scrollport.scrollWidth > scrollport.clientWidth) failures.push("scrollport overflows horizontally");

						for (const button of decisionButtons) {
							const rect = button.getBoundingClientRect();
							if (!contains(viewport, rect) || !hit(button, rect)) failures.push(`${button.textContent?.trim()} is clipped or covered`);
						}
						if (hasArea(intersection(decisionButtons[0]!.getBoundingClientRect(), decisionButtons[1]!.getBoundingClientRect()))) {
							failures.push("the decision buttons overlap");
						}

						const fields = [...document.querySelectorAll(fieldsSelector), ...(disclosure ? [disclosure] : [])];
						for (const [index, field] of fields.entries()) {
							if (!field.checkVisibility()) continue;
							const rect = field.getBoundingClientRect();
							const visible = intersection(rect, visibleScrollport);
							const name = `field ${index + 1} (${field.getAttribute("aria-label") ?? field.getAttribute("type") ?? field.tagName})`;
							if (field === focusedField && !contains(visibleScrollport, rect)) failures.push(`${name} is clipped after scrolling into view`);
							if (!hasArea(visible)) continue;
							if (hasArea(intersection(visible, barRect))) failures.push(`${name} is under the decision bar`);
							if (!hit(field, visible)) failures.push(`${name} cannot be reached at its visible center`);
						}
						return failures;
					}, { scrollport, decisionButtons, disclosure: disclosureElement, fieldsSelector, focusedField });
					expect.soft(failures, label).toEqual([]);
				}

				for (const [name, fraction] of positions) {
					const scrollError = await scrollport.evaluate((element, fraction) => {
						const top = (element.scrollHeight - element.clientHeight) * fraction;
						element.scrollTo({ top, behavior: "instant" });
						return Math.abs(element.scrollTop - top);
					}, fraction);
					expect(scrollError, `scrollport reached ${name}`).toBeLessThanOrEqual(1);
					await check(name);
					const screenshot = testInfo.outputPath(`${name}.png`);
					await page.screenshot({ path: screenshot });
					await testInfo.attach(name, { path: screenshot, contentType: "image/png" });
				}
				for (const [index, field] of [...await inputs.all(), ...(disclosure ? [disclosure] : [])].entries()) {
					if (!(await field.isEnabled())) continue;
					await field.focus();
					await field.scrollIntoViewIfNeeded();
					await check(`after focusing and scrolling control ${index + 1} into view`, await field.elementHandle());
				}
				if (disclosure) {
					const technical = page.locator("summary").filter({ hasText: /^Technical details$/ });
					const landmarks = [await inputs.last().elementHandle(), ...decisionButtons, await technical.elementHandle()];
					const order: number[] = [];
					const tabBudget = await page.locator("a,button,input,select,textarea,summary,[tabindex]").count();
					await inputs.first().focus();
					for (let tab = 0; tab < tabBudget; tab++) {
						await page.keyboard.press("Tab");
						const landmark = await page.evaluate((elements) => elements.indexOf(document.activeElement as HTMLElement), landmarks);
						if (landmark !== -1) order.push(landmark);
						if (landmark === landmarks.length - 1) break;
					}
					expect.soft(order, "tab order: last choice, Allow, Don’t allow, Technical details").toEqual([0, 1, 2, 3]);
				}
			});
		}
	});
}
