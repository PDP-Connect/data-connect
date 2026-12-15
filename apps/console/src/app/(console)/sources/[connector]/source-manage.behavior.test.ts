// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";

const calls: string[] = [];
let removalResult: string | undefined;
const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost",
});
Object.assign(globalThis, {
	React,
	document: dom.window.document,
	window: dom.window,
	HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", {
	configurable: true,
	value: dom.window.navigator,
});
mock.module("next/navigation", {
	namedExports: {
		usePathname: () => "/data-sources",
		useRouter: () => ({ refresh() {} }),
	},
});
mock.module("next/link", {
  namedExports: {
    default: ({ children, href }: { children: React.ReactNode; href: string }) => createElement("a", { href }, children),
  },
});
mock.module(new URL("./actions.ts", import.meta.url).href, {
	namedExports: {
		deleteConnectionAction: async () => {},
		removeConnectionInPlaceAction: async () => removalResult,
		revokeConnectionAction: async () => {},
		resetAndSyncConnectionAction: async (id: string) => {
			calls.push(id);
			return { ok: true };
		},
	},
});
const component = import("./connection-danger-zone.tsx");
async function mounted(
	run: (container: HTMLDivElement) => Promise<void>,
	activeRunId: string | null = null,
	appNames?: Promise<readonly string[] | null>,
) {
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const { createRoot } = await import("react-dom/client");
	const { ConnectionDangerZone } = await component;
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				createElement(ConnectionDangerZone, {
					connectionId: "cin_test",
					displayName: "Northwind, work",
					activeRunId,
					appNames,
				}),
			),
		);
		await run(container);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
}
async function click(container: HTMLElement, text: string) {
	// A Manage action is a row whose name is the action (GRAMMAR.md 4); a confirm's button says it alone.
	const buttons = [...container.querySelectorAll("button")].filter(
		(button) => button.textContent?.trim() === text || button.querySelector(".rr-g-row__name")?.textContent === text,
	);
	assert.ok(buttons.length, text);
	await act(async () => buttons.at(-1)?.click());
}
test("copy again requires confirmation; Cancel makes no request", async () => {
	calls.length = 0;
	await mounted(async (container) => {
		await click(container, "Copy everything again");
		assert.ok(container.querySelector('[role="alertdialog"]'));
		assert.deepEqual(calls, []);
		await click(container, "Cancel");
		assert.deepEqual(calls, []);
		await click(container, "Copy everything again");
		await click(container, "Copy everything again");
		assert.deepEqual(calls, ["cin_test"]);
	});
});
test("the removal form replaces its row and keeps its fields and keyboard focus", async () => {
	await mounted(async (container) => {
		assert.equal(container.querySelector("form"), null);
		await click(container, "Remove Northwind, work");
		const dialog = container.querySelector('[role="alertdialog"]');
		assert.ok(dialog);
		assert.equal(dom.window.document.activeElement, dialog);
		assert.ok(![...container.querySelectorAll("button .rr-g-row__name")].some(name => name.textContent === "Remove Northwind, work"));
		const form = container.querySelector("form");
		assert.ok(form);
		assert.match(form.textContent ?? "", /Your records are kept\. Apps that can read them still can\./);
		const fields = new dom.window.FormData(form);
		assert.equal(fields.get("connection_id"), "cin_test");
		assert.equal(fields.get("confirm_revoke"), "yes");
		await click(container, "Cancel");
		assert.equal(container.querySelector("form"), null);
		assert.equal(dom.window.document.activeElement?.querySelector(".rr-g-row__name")?.textContent, "Remove Northwind, work");
	});
});
function keptRecordsDescription(container: HTMLElement): HTMLElement {
  // The form also carries a hidden value="keep" for submission, so select
  // the visible radio associated with the user's consequence description.
  const keep = container.querySelector<HTMLInputElement>('input[type="radio"][value="keep"]');
  assert.ok(keep);
  const descriptionId = keep.getAttribute("aria-describedby");
  assert.ok(descriptionId);
  const description = dom.window.document.getElementById(descriptionId);
  assert.ok(description);
  return description;
}

for (const [names, consequence] of [
  [[], "Apps can no longer read them from DataConnect."],
  [["Archive Reader"], "Archive Reader can still read them. You can end that under Apps."],
  [["Archive Reader", "Claude"], "Archive Reader and Claude can still read them. You can end that under Apps."],
  [["Archive Reader", "Claude", "Calendar Reader"], "3 apps can still read them. You can end that under Apps."],
] as const) {
  test(`keeping records describes ${names.length} reading apps and leaves the delete choice unchanged`, async () => {
    const appNames = Promise.resolve(names);
    await mounted(async (container) => {
      await click(container, "Remove Northwind, work");
      await act(async () => {
        await appNames;
      });
      const description = keptRecordsDescription(container);
      assert.equal(description.textContent, `Stops syncing and signs DataConnect out of Northwind, work. Your records are kept. ${consequence}`);
      const link = description.querySelector("a");
      assert.equal(link?.getAttribute("href"), names.length ? "/apps" : undefined);
      assert.equal(link?.textContent, names.length ? "Apps" : undefined);
      assert.equal(link?.closest("label"), names.length ? null : undefined);
      assert.equal(container.querySelector('input[value="erase"] + span .rr-g-second')?.textContent,
        "Deletes DataConnect’s saved copy for Northwind, work on your server. This cannot be undone. Apps keep any copies they already took, but stop receiving future records from this account.");
    }, null, appNames);
  });
}

test("a pending or failed Apps read keeps the general consequence without a link", async () => {
  const pending = Promise.withResolvers<readonly string[] | null>();
  await mounted(async (container) => {
    await click(container, "Remove Northwind, work");
    const verifyFallback = () => {
      const description = keptRecordsDescription(container);
      assert.equal(description.textContent, "Stops syncing and signs DataConnect out of Northwind, work. Your records are kept. Apps that can read them still can.");
      assert.equal(description.querySelector("a"), null);
    };
    verifyFallback();
    await act(async () => pending.resolve(null));
    verifyFallback();
  }, null, pending.promise);
});

test("a missing connection leaves the refusal on the open form", async () => {
  const previousFormData = globalThis.FormData;
  Object.assign(globalThis, { FormData: dom.window.FormData });
  removalResult = "That access was already removed.";
  try {
    await mounted(async (container) => {
      await click(container, "Remove Northwind, work");
      await act(async () => container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
      assert.equal(container.querySelector('[role="alert"]')?.textContent, removalResult);
      assert.ok(container.querySelector('[role="alertdialog"]'));
    });
  } finally { removalResult = undefined; Object.assign(globalThis, { FormData: previousFormData }); }
});
test("delete confirms by name, then posts the original id and active run", async () => {
	await mounted(async (container) => {
		await click(container, "Remove Northwind, work");
		await act(async () => container.querySelector<HTMLInputElement>('input[value="erase"]')?.click());
		const input = container.querySelector<HTMLInputElement>(
			"#confirm-delete-input",
		);
		const submit = container.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		);
		const form = container.querySelector("form");
		assert.ok(input && submit && form);
		assert.ok(submit.disabled);
		assert.equal(submit.textContent, "Stop the sync and delete");
		const setValue = Object.getOwnPropertyDescriptor(
			dom.window.HTMLInputElement.prototype,
			"value",
		)?.set;
		assert.ok(setValue);
		for (const [typed, enabled] of [
			["cin_test", false],
			["Northwind", false],
			["Northwind, work", true],
		] as const) {
			await act(async () => {
				setValue.call(input, typed);
				input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
				input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			});
			assert.equal(!submit.disabled, enabled, typed);
			const fields = new dom.window.FormData(form);
			assert.equal(fields.get("confirm_delete"), enabled ? "cin_test" : "");
			assert.equal(fields.get("connection_id"), "cin_test");
			assert.equal(fields.get("cancel_run_id"), "run_test");
		}
	}, "run_test");
});

test("the desktop confirmation says where the records will be erased", async () => {
  const { ConnectionDangerZone } = await component;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const html = renderToStaticMarkup(createElement(ConnectionDangerZone, {
    connectionId: "personal",
    dataHome: "desktop",
    displayName: "Practice source",
    initialDialog: "delete",
  }));
  assert.match(html, /Deletes DataConnect’s saved copy for Practice source on the computer running DataConnect/);
  assert.doesNotMatch(html, /on your server/);
});

test("two accounts keep deletion and active-run cancellation scoped to the selected account", async () => {
  const { ConnectionDangerZone } = await component;
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          React.Fragment,
          null,
          createElement(ConnectionDangerZone, {
            connectionId: "personal",
            displayName: "Personal",
            activeRunId: "personal-run",
            initialDialog: "delete",
          }),
          createElement(ConnectionDangerZone, { connectionId: "work", displayName: "Work" }),
        ),
      ),
    );
    const forms = [...container.querySelectorAll("form")];
    assert.equal(forms.length, 1);
    const fields = new dom.window.FormData(forms[0]);
    assert.equal(fields.get("connection_id"), "personal");
    assert.equal(fields.get("cancel_run_id"), "personal-run");
    assert.doesNotMatch(container.textContent ?? "", /other.*(account|connection).*session/i);
    assert.match(container.textContent ?? "", /Deletes DataConnect’s saved copy for Personal on your server/);
    assert.match(container.textContent ?? "", /copies they already took/i);
    assert.match(container.textContent ?? "", /future|stop.*receiv|no longer.*read/i);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
