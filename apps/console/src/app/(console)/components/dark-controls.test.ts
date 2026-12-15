// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	launchBrowser,
	openShippedPage,
	resolveColor,
} from "../explore/compiled-console-css.harness.ts";

const CONTROLS = `
<div class="pdpp-dialog-backdrop" data-open></div>
<div class="pdpp-dialog pdpp-dialog--sheet">
	<input type="checkbox" aria-label="Check">
	<label class="rr-g-field"><input type="text" aria-label="Field"></label>
	<label class="rr-g-check opacity-60"><input type="radio" disabled>Unavailable choice</label>
	<label class="rr-g-check"><input type="radio" id="unavailable-selected" checked disabled>Unavailable selection</label>
	<label class="rr-g-check"><input type="radio" id="available-selected" checked>Available selection</label>
	<button class="rr-g-switch" role="switch" aria-checked="false"></button>
	<button class="rr-g-switch" role="switch" aria-checked="true"></button>
	<button class="pdpp-btn" disabled>Allow</button>
	<button class="pdpp-btn pdpp-btn--destructive" disabled>Delete the records and remove</button>
	<button class="pdpp-btn pdpp-btn--ghost" disabled>Remove from this list</button>
	<button class="pdpp-btn pdpp-btn--ghost">Cancel</button>
	<span class="pdpp-monogram pdpp-monogram--tinted" data-initials="PA" style="--pdpp-monogram-hue: 153"></span>
	<ol class="rr-g-steps-path">
		<li data-state="current"><span class="rr-g-steps-path__number">1</span></li>
		<li data-state="later"><span class="rr-g-steps-path__number">2</span></li>
		<li data-state="later"><span class="rr-g-steps-path__number">3</span></li>
	</ol>
</div>`;

test("dark controls have findable edges, readable unavailable labels and a dimmed page behind dialogs", async (t) => {
	const browser = await launchBrowser();
	t.after(() => browser.close());
	const page = await openShippedPage(browser, CONTROLS, {
		theme: "dark",
		viewportWidth: 390,
		width: 390,
		// Model a reserved scroll-lock gutter so the backdrop has to cover it.
		extraCss: "html { overflow-y: scroll; scrollbar-gutter: stable }",
	});

	// tsx keeps the names of nested functions when it compiles this callback.
	await page.addScriptTag({ content: "globalThis.__name = (fn) => fn;" });
	const measurements = await page.evaluate(() => {
		const style = (selector: string, pseudo?: string) => {
			const element = document.querySelector(selector);
			if (!element) throw new Error(`Missing control: ${selector}`);
			return getComputedStyle(element, pseudo);
		};
		const canvas = document.createElement("canvas");
		canvas.width = 2;
		canvas.height = 1;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) throw new Error("No canvas context");

		// Paint the control into the first pixel, then composite the entire
		// control over its surface in the second pixel at the element's opacity.
		const luminance = (surface: string, paint = surface, opacity = 1, fill = "transparent") => {
			ctx.clearRect(0, 0, 2, 1);
			ctx.globalAlpha = 1;
			ctx.fillStyle = fill;
			ctx.fillRect(0, 0, 1, 1);
			ctx.fillStyle = paint;
			ctx.fillRect(0, 0, 1, 1);
			ctx.fillStyle = surface;
			ctx.fillRect(1, 0, 1, 1);
			ctx.globalAlpha = opacity;
			ctx.drawImage(canvas, 0, 0, 1, 1, 1, 0, 1, 1);
			const rgb = ctx.getImageData(1, 0, 1, 1).data;
			const linear = (value: number) => {
				const channel = value / 255;
				return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
			};
			return 0.2126 * linear(rgb[0] ?? 0) + 0.7152 * linear(rgb[1] ?? 0) + 0.0722 * linear(rgb[2] ?? 0);
		};

		const dialog = style(".pdpp-dialog");
		const surface = dialog.backgroundColor;
		const dialogLight = luminance(surface);
		const pageColor = style("html").getPropertyValue("--background");
		const pageLight = luminance(pageColor);
		const backdrop = document.querySelector(".pdpp-dialog-backdrop")?.getBoundingClientRect();
		const checkbox = style('input[type="checkbox"]');
		const radioLabel = style(".rr-g-check");
		const unavailableSelected = style("#unavailable-selected");
		const live = style(".pdpp-btn--ghost:enabled");
		const onTrack = style('[aria-checked="true"]');
		const onKnob = style('[aria-checked="true"]', "::after");
		const tile = style(".pdpp-monogram");
		const tileLight = luminance(surface, tile.backgroundColor);
		const tileBorder = tile.boxShadow.match(/oklch\([^)]+\)|rgba?\([^)]+\)/)?.[0] ?? "transparent";
		const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
		const edge = (selector: string) => luminance(surface, style(selector).borderTopColor);
		const unavailable = [".pdpp-btn", ".pdpp-btn--destructive", ".pdpp-btn--ghost"].map((selector) => {
			const button = style(`${selector}:disabled`);
			const opacity = Number(button.opacity);
			return {
				name: selector,
				label: contrast(luminance(surface, button.color, opacity, button.backgroundColor), luminance(surface, button.backgroundColor, opacity)),
				fill: luminance(surface, button.backgroundColor, opacity),
				edge: contrast(luminance(surface, button.borderTopColor, opacity), dialogLight),
				labelLight: luminance(surface, button.color, opacity, button.backgroundColor),
			};
		});
		return {
			dialogLight,
			raisedLight: luminance(style("html").getPropertyValue("--secondary")),
			pageLight,
			backdropLight: luminance(pageColor, style(".pdpp-dialog-backdrop").backgroundColor),
			backdropCoversViewport: backdrop?.top === 0 && backdrop?.left === 0 &&
				backdrop?.right === window.innerWidth && backdrop?.bottom === window.innerHeight,
			checkboxEmpty: checkbox.appearance === "none" && checkbox.backgroundColor === "rgba(0, 0, 0, 0)",
			fieldEdge: contrast(edge('input[type="text"]'), dialogLight),
			checkEdge: contrast(edge('input[type="checkbox"]'), dialogLight),
			offSwitchEdge: contrast(edge('[aria-checked="false"]'), dialogLight),
			liveButtonEdge: contrast(luminance(surface, live.borderTopColor), dialogLight),
			liveButtonLabel: luminance(surface, live.color),
			radioEdge: contrast(luminance(surface, style('input[type="radio"]').borderTopColor, Number(radioLabel.opacity)), dialogLight),
			unavailableSelectedEdge: contrast(edge("#unavailable-selected"), dialogLight),
			availableSelectedEdge: contrast(edge("#available-selected"), dialogLight),
			unavailableSelectedMark: unavailableSelected.backgroundImage.includes(unavailableSelected.borderTopColor),
			radioLabel: contrast(luminance(surface, radioLabel.color, Number(radioLabel.opacity)), dialogLight),
			knobLight: luminance(onKnob.backgroundColor),
			trackLight: luminance(onTrack.backgroundColor),
			panelEdge: contrast(luminance(surface, dialog.borderTopColor), dialogLight),
			tileBorder: contrast(luminance(surface, tileBorder, 1, tile.backgroundColor), tileLight),
			tileLabel: contrast(luminance(surface, tile.color), tileLight),
			laterStep: contrast(edge('[data-state="later"] .rr-g-steps-path__number'), dialogLight),
			stepLine: contrast(luminance(surface, style('[data-state="later"]', "::before").backgroundColor), dialogLight),
			currentStep: contrast(luminance(surface, style('[data-state="current"] .rr-g-steps-path__number').backgroundColor), dialogLight),
			unavailable,
		};
	});
	const { unavailable, ...colors } = measurements;
	const minimum = 3;
	const problems = [
		colors.backdropLight < colors.pageLight || "the backdrop must darken the page",
		colors.backdropCoversViewport || "the backdrop must cover the viewport",
		colors.dialogLight > Math.max(colors.pageLight, colors.raisedLight) || "the dialog must be brighter than page surfaces",
		colors.panelEdge >= minimum || `dialog edge ${colors.panelEdge.toFixed(2)}:1`,
		colors.checkboxEmpty || "the unchecked box must have an unfilled interior",
		colors.unavailableSelectedMark && colors.unavailableSelectedEdge < colors.availableSelectedEdge ||
			"an unavailable selection must keep its mark and recede behind a live selection",
		colors.knobLight > colors.trackLight || "the switch knob must be lighter than its track",
		colors.laterStep < colors.currentStep && colors.stepLine < colors.currentStep || "later steps must recede behind the current one",
		...Object.entries({
			"field edge": colors.fieldEdge,
			"checkbox edge": colors.checkEdge,
			"off switch edge": colors.offSwitchEdge,
			"live outlined button edge": colors.liveButtonEdge,
			"unavailable radio edge": colors.radioEdge,
			"unavailable selected radio edge": colors.unavailableSelectedEdge,
			"unavailable radio label": colors.radioLabel,
			"tile letters": colors.tileLabel,
			"tile edge": colors.tileBorder,
			"later step outline": colors.laterStep,
			"steps joining line": colors.stepLine,
		}).map(([name, ratio]) => ratio >= minimum || `${name} ${ratio.toFixed(2)}:1`),
		...unavailable.map(({ name, label, labelLight }) =>
			(label >= minimum && labelLight < colors.liveButtonLabel) || `${name} unavailable label ${label.toFixed(2)}:1 or brighter than Cancel`,
		),
		...unavailable.slice(1).map(({ name, edge }) =>
			(edge >= minimum && edge < colors.liveButtonEdge) || `${name} unavailable edge ${edge.toFixed(2)}:1 or brighter than Cancel's outline`,
		),
		(unavailable[0]?.fill ?? 1) <= colors.dialogLight + 0.02 || "the unavailable main button fill must stay close to its surface",
	];
	assert.deepEqual(problems.filter((result) => result !== true), []);
});

test("the dialog dims the scrollbar gutter as well as the page", async (t) => {
	const browser = await launchBrowser();
	t.after(() => browser.close());
	const page = await openShippedPage(browser, CONTROLS, {
		theme: "dark",
		viewportWidth: 390,
		width: 390,
		extraCss: "html { overflow: hidden; scrollbar-gutter: stable }",
	});
	const picture = (await page.screenshot()).toString("base64");
	const difference = await page.evaluate(async (png) => {
		const image = new Image();
		image.src = `data:image/png;base64,${png}`;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = image.naturalWidth;
		canvas.height = 1;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("No canvas context");
		ctx.drawImage(image, 0, 0);
		const edge = ctx.getImageData(canvas.width - 1, 0, 1, 1).data;
		const page = ctx.getImageData(canvas.width - 32, 0, 1, 1).data;
		return Math.abs((edge[0] ?? 0) - (page[0] ?? 0));
	}, picture);
	assert.ok(difference <= 2, `the gutter differs from the dimmed page by ${difference} red-channel values`);
});

test("the light switch keeps a light knob on the colored track", async (t) => {
	const browser = await launchBrowser();
	t.after(() => browser.close());
	const page = await openShippedPage(browser, CONTROLS, { theme: "light" });
	const { knob, track } = await page.locator('[aria-checked="true"]').evaluate((element) => ({
		knob: getComputedStyle(element, "::after").backgroundColor,
		track: getComputedStyle(element).backgroundColor,
	}));
	const [knobRgb, trackRgb] = await Promise.all([resolveColor(page, knob), resolveColor(page, track)]);
	assert.ok(knobRgb.r > trackRgb.r && knobRgb.g > trackRgb.g && knobRgb.b > trackRgb.b);
});

test("dark checkboxes keep their size when checked, including an explicitly sized box", async (t) => {
	const browser = await launchBrowser();
	t.after(() => browser.close());
	const page = await openShippedPage(
		browser,
		'<label><input type="checkbox"> Include this source</label>' +
			'<label><input type="checkbox" class="h-3.5 w-3.5"> Show column</label>',
		{ theme: "dark" },
	);
	for (const name of ["Include this source", "Show column"]) {
		const checkbox = page.getByRole("checkbox", { name });
		const empty = await checkbox.boundingBox();
		assert.ok(empty);
		if (name === "Show column") {
			assert.equal(empty.width, 14);
			assert.equal(empty.height, 14);
		}
		await checkbox.check();
		assert.deepEqual(await checkbox.boundingBox(), empty);
	}
});

// The console approval page's counterpart to the hosted page's checkbox parity
// test (reference-implementation/test/hosted-mcp-picker-viewport.test.ts): the
// source, type and confirmation boxes are one shape in both themes, so the
// confirmation box a person must tick before Allow never reads as a different
// control. The consent screen's own sheet is layered over the shipped console
// CSS exactly as the page layers it; class names are the module's unhashed
// source names.
test("the console confirmation checkbox uses the same style as the source and type checkboxes in light and dark", async (t) => {
	const consentCss = readFileSync(
		new URL(
			"../../../components/consent-screen/consent-screen.module.css",
			import.meta.url,
		),
		"utf8",
	);
	const browser = await launchBrowser();
	t.after(() => browser.close());
	for (const theme of ["light", "dark"] as const) {
		const page = await openShippedPage(
			browser,
			'<label class="sourceLabel"><input type="checkbox" data-box="source">Steam</label>' +
				'<div class="streamRow"><input type="checkbox" data-box="stream"></div>' +
				'<label class="confirmTick"><input type="checkbox" data-box="confirm">This is what I want to share.</label>',
			{ extraCss: consentCss, theme },
		);
		const shapes = await page.evaluate(() =>
			["source", "stream", "confirm"].map((name) => {
				const element = document.querySelector(`[data-box="${name}"]`);
				if (!element) throw new Error(`Missing checkbox: ${name}`);
				const style = getComputedStyle(element);
				return [style.width, style.height, style.appearance, style.accentColor];
			}),
		);
		assert.equal(shapes[0]?.[0], "18px", theme);
		assert.deepEqual(shapes[1], shapes[0], theme);
		assert.deepEqual(shapes[2], shapes[0], theme);
		await page.close();
	}
});
