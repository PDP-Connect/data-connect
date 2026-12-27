// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalEndingWords } from "@pdpp/display";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { InlineQuestion, RemoveAccessConfirmation, ReviewAppRemoval } from "./remove-access-confirmation.tsx";

// The vendored button compiles with the classic JSX runtime under tests.
(globalThis as { React?: typeof React }).React = React;
globalThis.requestAnimationFrame ??= (callback) => { callback(0); return 0; };

function noAction(): void {
  // Rendering proof only.
}

const BANNED = /\b(grant|bearer|scope|manifest|stream|connector|OAuth|PKCE)\b/i;
const FORM_RE = /<form[^>]*>([\s\S]*?)<\/form>/;
const CANCEL_RE = /<button[^>]*type="button"[^>]*>[\s\S]*?Cancel[\s\S]*?<\/button>/;

test("the confirmation posts the named ids with the confirmation field, and Cancel sits outside the form", () => {
  const html = renderToStaticMarkup(
    React.createElement(RemoveAccessConfirmation, {
      action: noAction,
      app: "Chat helper",
      retention: ["Chat helper states no limit for keeping your data."],
      fields: [
        ["grant_id", "access-1"],
        ["return_to", "/apps/access-1"],
      ],
      id: "remove-1",
      onCancel: noAction,
      sentence: "Chat helper will no longer read Gmail.",
      submitLabel: "Remove this access",
    })
  );
  // RAISE-RULES 5: the step names what will happen in one sentence.
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /Chat helper will no longer read Gmail\./);
  // Sweep 12-14 row 17: the question is in heading weight, asked once.
  assert.match(html, /<p class="[^"]*font-semibold[^"]*" id="remove-1" tabindex="-1">/);
  assert.equal(html.match(/Remove this access/g)?.length, 1);
  const form = FORM_RE.exec(html)?.[1] ?? "";
  assert.ok(form, html);
  assert.match(form, /name="grant_id"[^>]*value="access-1"/);
  assert.match(form, /name="confirm_revoke"[^>]*value="yes"/);
  assert.match(form, /type="submit"[\s\S]*?Remove this access/);
  // Cancel is a plain button and is not inside the form, so it cannot post anything.
  assert.doesNotMatch(form, /Cancel/);
  assert.match(html.slice(html.indexOf("</form>")), CANCEL_RE);
  assert.doesNotMatch(html.replace(/name="grant_id"/g, ""), BANNED);
});

test("the confirmation asks what happens to the data, chooses nothing itself, and waits for the answer", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: noAction, app: "Chat helper", retention: ["Chat helper states no limit for keeping your data."],
      fields: [["grant_id", "access-1"]], id: "remove-1", onCancel: noAction, sentence: "Access will end.", submitLabel: "Remove access",
    })));
    const choices = [...dom.window.document.querySelectorAll<HTMLInputElement>('input[name="pdpp_disposition"]')];
    assert.deepEqual(choices.map((choice) => [choice.value, choice.checked]), [["keep", false], ["delete", false]]);
    assert.equal(dom.window.document.querySelector("[data-ending-terms]"), null, "no full terms before an answer is picked");
    const submit = dom.window.document.querySelector<HTMLButtonElement>("[data-ending-submit]")!;
    assert.equal(submit.disabled, true);
    await act(async () => choices[0]!.click());
    assert.match(dom.window.document.querySelector('[data-ending-terms="keep"]')?.textContent ?? "", /states no limit for keeping your data/);
    assert.equal(submit.disabled, false);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("Cancel closes the confirmation without calling the removal action", async () => {
  let actionCalls = 0;
  let cancelCalls = 0;
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: () => { actionCalls += 1; }, app: "Chat helper", retention: [], fields: [["package_id", "package-1"]], id: "remove-package",
      onCancel: () => { cancelCalls += 1; }, sentence: "Access will be removed.", submitLabel: "Remove access",
    })));
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
    assert.equal(cancelCalls, 1);
    assert.equal(actionCalls, 0);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("a missing access message stays in the open confirmation", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/apps" });
  const previous = { document: globalThis.document, window: globalThis.window, FormData: globalThis.FormData };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: async () => ({ message: "That access was already removed." }), app: "Chat helper", retention: [], fields: [["package_id", "missing"]],
      id: "remove-package", onCancel: noAction, sentence: "Access will be removed.", submitLabel: "Remove access",
    })));
    await act(async () => dom.window.document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(dom.window.document.querySelector('[role="alert"]')?.textContent, "That access was already removed.");
    assert.ok(dom.window.document.querySelector('[role="alertdialog"]'));
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("full-app review submits only explicit per-row choices and clears them when the review shifts", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  type Props = React.ComponentProps<typeof ReviewAppRemoval>;
  type Grant = Awaited<ReturnType<Props["review"]>>["grants"][number];
  const grant = (id: string, effect: Grant["effect"], required: boolean): Grant => ({
    grant_id: id, source_id: id, issued_at: "2026-01-02", access_mode: "read",
    read_state: effect === "end" ? "active" : "expired", ended_at: null,
    effect, disposition_required: required, stage: required ? "offered" : "recorded",
    options: { keep: { statements: ["Retention term"] }, delete: { statements: ["Deletion term"] } },
  });
  let reviewCalls = 0;
  const posts: Parameters<Props["end"]>[0][] = [];
  try {
    await act(async () => root.render(React.createElement(ReviewAppRemoval, {
      app: "Chat helper", id: "full", sentence: "Remove access?", submitLabel: "Remove access", clientIds: ["client"],
      review: async () => { reviewCalls++; return { grants: [grant("first", "end", true), grant("second", "record", true), grant("locked", "record", false)] }; },
      end: async (input) => { posts.push(input); return { complete: false, grants: [] }; },
      sourceName: (row) => row.source_id ?? "Other", date: (value) => value, onCancel: noAction,
      onComplete: () => assert.fail("an incomplete change must not close"),
    })));
    const doc = dom.window.document;
    const submit = doc.querySelector<HTMLButtonElement>("[data-ending-submit]")!;
    assert.equal(submit.disabled, true);
    assert.equal(doc.querySelectorAll("input:checked").length, 0);
    assert.match(doc.body.textContent!, /It will no longer read:/);
    assert.match(doc.body.textContent!, /Access that already ended/);
    const waitsFor = () => doc.getElementById(submit.getAttribute("aria-describedby") ?? "")?.textContent;
    assert.equal(waitsFor(), "Choose one to continue.", "the disabled button says what it waits for");
    await act(async () => doc.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    assert.equal(doc.querySelector('input[name="full-all"]'), null, "one way of answering is on the page at a time");
    await act(async () => doc.querySelector<HTMLInputElement>('input[name="full-end-0"][value="keep"]')!.click());
    assert.equal(submit.disabled, true);
    await act(async () => doc.querySelector<HTMLInputElement>('input[name="full-record-0"][value="delete"]')!.click());
    assert.equal(waitsFor(), undefined, "nothing is waited for once each one is answered");
    await act(async () => submit.click());
    assert.deepEqual(posts, [{ action: "disconnect_client", client_id: "client", dispositions: { first: "keep", second: "delete" } }]);
    assert.equal(reviewCalls, 2);
    assert.equal(doc.querySelector<HTMLButtonElement>("[data-ending-submit]")!.disabled, true);
    assert.equal(doc.querySelectorAll("input:checked").length, 0);
    assert.match(doc.querySelector('[role="alert"]')!.textContent!, /New access was given while you were deciding\. Check the list again\./);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("an inline removal question cannot close while its removal is pending", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const submitting = { current: false };
  let cancelled = 0;
  const escape = () => doc.querySelector('[role="alertdialog"]')!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  try {
    await act(async () => root.render(React.createElement(InlineQuestion, {
      title: "Remove access?", onCancel: () => { cancelled++; }, returnFocus: () => null, submitting,
      children: (close) => React.createElement("button", { onClick: close, type: "button" }, "Cancel"),
    })));
    const cancel = () => doc.querySelector("button")!.click();
    await act(async () => { escape(); cancel(); });
    assert.equal(cancelled, 2);
    submitting.current = true;
    await act(async () => { escape(); cancel(); });
    assert.equal(cancelled, 2, "the question remains open during removal");
    submitting.current = false;
    await act(async () => { escape(); cancel(); });
    assert.equal(cancelled, 4, "the question can close again after removal settles");
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

type ReviewProps = React.ComponentProps<typeof ReviewAppRemoval>;
type ReviewGrant = Awaited<ReturnType<ReviewProps["review"]>>["grants"][number];

function reviewGrant(id: string, source: string, needsChoice = true): ReviewGrant {
  return {
    grant_id: id, source_id: source, issued_at: "2026-01-02", access_mode: "read",
    read_state: needsChoice ? "active" : "expired", ended_at: null,
    effect: needsChoice ? "end" : "record", disposition_required: needsChoice,
    stage: needsChoice ? "offered" : "recorded",
    options: { keep: { statements: ["Retention term"] }, delete: { statements: ["Deletion term"] } },
  };
}

async function withRemoval(
  overrides: Pick<ReviewProps, "review" | "end"> & Partial<Pick<ReviewProps, "answerEnded" | "deleteKept" | "clientIds" | "onComplete" | "removesWithoutAccess">>,
  check: (doc: Document) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(ReviewAppRemoval, {
      app: "Chat helper", id: "full", sentence: "Remove access?", submitLabel: "Remove access",
      clientIds: ["client"], sourceName: (row) => row.source_id ?? "Other", date: (value) => value,
      onCancel: noAction, onComplete: () => assert.fail("unexpected completion"), ...overrides,
    })));
    await check(doc);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
}

const submitRemoval = (doc: Document) => doc.querySelector<HTMLButtonElement>("[data-ending-submit]")!;
const allKeep = (doc: Document) => doc.querySelector<HTMLInputElement>('input[name="full-all"][value="keep"]')!;
const completeRemoval: Awaited<ReturnType<ReviewProps["end"]>> = { complete: true, grants: [] };

test("failed app review cannot submit and Try again reads the list exactly once", async () => {
  let reads = 0;
  await withRemoval({
    review: async () => {
      if (++reads === 1) throw new Error("fixture review unavailable");
      return { grants: [reviewGrant("one", "Calendar")] };
    },
    end: async () => assert.fail("failed review must not submit"),
  }, async (doc) => {
    assert.equal(reads, 1);
    assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /access list could not be read/);
    assert.equal(submitRemoval(doc).disabled, true);
    await act(async () => submitRemoval(doc).click());
    const retry = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    assert.ok(retry);
    await act(async () => retry.click());
    assert.equal(reads, 2);
    assert.equal(doc.querySelector('[role="alert"]'), null);
    assert.match(doc.body.textContent!, /Calendar/);
    assert.equal(submitRemoval(doc).disabled, true);
  });
});

test("a second registration failure refreshes both lists without replaying the first choice", async () => {
  const reads: string[] = [];
  const posts: Parameters<ReviewProps["end"]>[0][] = [];
  let completed = 0;
  await withRemoval({
    clientIds: ["first", "second"],
    review: async (id) => {
      reads.push(id);
      return { grants: id === "first" && posts.length > 0 ? [] : [reviewGrant(id, id === "first" ? "Calendar" : "Photos")] };
    },
    end: async (input) => {
      posts.push(input);
      if (posts.length === 2) throw new Error("fixture second registration failed");
      return completeRemoval;
    },
    onComplete: () => { completed++; },
  }, async (doc) => {
    assert.deepEqual(reads, ["first", "second"]);
    await act(async () => allKeep(doc).click());
    await act(async () => submitRemoval(doc).click());
    assert.deepEqual(posts, [
      { action: "disconnect_client", client_id: "first", dispositions: { first: "keep" } },
      { action: "disconnect_client", client_id: "second", dispositions: { second: "keep" } },
    ]);
    assert.deepEqual(reads, ["first", "second", "first", "second"]);
    assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /could not be removed completely/);
    assert.equal(doc.querySelectorAll("input:checked").length, 0);
    assert.equal(submitRemoval(doc).disabled, true);
    await act(async () => submitRemoval(doc).click());
    assert.equal(posts.length, 2);
    assert.equal(completed, 0);
    await act(async () => doc.querySelector<HTMLInputElement>('input[name="full-all"][value="delete"]')!.click());
    await act(async () => submitRemoval(doc).click());
    assert.deepEqual(posts.slice(2), [
      { action: "disconnect_client", client_id: "second", dispositions: { second: "delete" } },
    ]);
    assert.equal(completed, 1);
  });
});

test("an empty registration is skipped when another registration can be removed", async () => {
  const posts: Parameters<ReviewProps["end"]>[0][] = [];
  await withRemoval({
    clientIds: ["empty", "populated"],
    review: async (id) => ({ grants: id === "empty" ? [] : [reviewGrant("one", "Calendar")] }),
    end: async (input) => { posts.push(input); return completeRemoval; },
    onComplete: noAction,
  }, async (doc) => {
    await act(async () => allKeep(doc).click());
    await act(async () => submitRemoval(doc).click());
    assert.deepEqual(posts, [{ action: "disconnect_client", client_id: "populated", dispositions: { one: "keep" } }]);
  });
});

test("two submit clicks while the first request is pending send one request per registration", async () => {
  const posts: Parameters<ReviewProps["end"]>[0][] = [];
  let settle!: () => void;
  const pending = new Promise<void>((resolve) => { settle = resolve; });
  let completed = 0;
  await withRemoval({
    clientIds: ["first", "second"],
    review: async (id) => ({ grants: [reviewGrant(id, "Calendar")] }),
    end: async (input) => { posts.push(input); if ("client_id" in input && input.client_id === "first") await pending; return completeRemoval; },
    onComplete: () => { completed++; },
  }, async (doc) => {
    await act(async () => allKeep(doc).click());
    await act(async () => {
      const button = submitRemoval(doc);
      button.click();
      button.click();
    });
    assert.equal(posts.length, 1);
    assert.equal(submitRemoval(doc).disabled, true);
    await act(async () => settle());
    assert.deepEqual(posts.map((input) => "client_id" in input && input.client_id), ["first", "second"]);
    assert.equal(completed, 1);
  });
});

test("already recorded delete requests can submit without any disposition", async () => {
  const posts: Parameters<ReviewProps["end"]>[0][] = [];
  let completed = 0;
  await withRemoval({
    review: async () => ({ grants: [reviewGrant("recorded", "Calendar", false)] }),
    end: async (input) => { posts.push(input); return completeRemoval; },
    onComplete: () => { completed++; },
  }, async (doc) => {
    assert.match(doc.body.textContent!, /Delete request recorded/);
    assert.equal(doc.querySelectorAll('input[type="radio"]').length, 0);
    assert.equal(submitRemoval(doc).disabled, false);
    await act(async () => submitRemoval(doc).click());
    assert.deepEqual(posts, [{ action: "disconnect_client", client_id: "client", dispositions: {} }]);
    assert.equal(completed, 1);
  });
});

test("each source has its own native radio group and source-specific legend", async () => {
  await withRemoval({
    review: async () => ({ grants: [reviewGrant("one", "Calendar"), reviewGrant("two", "Photos")] }),
    end: async () => assert.fail("radio navigation must not submit"),
  }, async (doc) => {
    await act(async () => doc.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const groups = [...doc.querySelectorAll("fieldset")].filter((group) => group.querySelector(":scope > legend"));
    const description = groups.map((group) => {
      const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
      assert.equal(radios.length, 2);
      assert.equal(radios[0]!.name, radios[1]!.name);
      assert.notEqual(radios[0]!.name, "");
      radios[0]!.focus();
      assert.equal(doc.activeElement, radios[0]);
      return [radios[0]!.name, group.querySelector("legend")!.textContent];
    });
    assert.deepEqual(description, [
      ["full-end-0", "What happens to the data from Calendar?"],
      ["full-end-1", "What happens to the data from Photos?"],
    ]);
    // An answer given one way does not stay behind, unseen, when the person answers the other way.
    await act(async () => doc.querySelector<HTMLInputElement>('input[name="full-end-0"][value="keep"]')!.click());
    await act(async () => doc.querySelector<HTMLInputElement>('input[name="full-end-1"][value="keep"]')!.click());
    assert.equal(submitRemoval(doc).disabled, false);
    await act(async () => doc.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    assert.equal(submitRemoval(doc).disabled, true);
    assert.equal(doc.querySelectorAll("input:checked").length, 0);
  });
});

test("changing the way of answering moves the focus to the first question of that way", async () => {
  await withRemoval({
    review: async () => ({ grants: [reviewGrant("one", "Calendar"), reviewGrant("two", "Photos")] }),
    end: async () => assert.fail("nothing is answered yet"),
  }, async (doc) => {
    const otherWay = () => act(async () => doc.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await otherWay();
    assert.equal((doc.activeElement as HTMLInputElement).name, "full-end-0");
    await otherWay();
    assert.equal((doc.activeElement as HTMLInputElement).name, "full-all");
    assert.equal(doc.querySelectorAll("input:checked").length, 0, "the focus answers nothing");
  });
});

test("one access or several, the question is the same, and only several can be answered one by one", async () => {
  for (const sources of [["Calendar"], ["Calendar", "Photos"]]) {
    await withRemoval({
      review: async () => ({ grants: sources.map((source) => reviewGrant(source, source)) }),
      end: async () => assert.fail("nothing is answered yet"),
    }, async (doc) => {
      assert.equal(doc.querySelector("fieldset > legend")?.textContent, approvalEndingWords.question("Chat helper"));
      assert.equal([...doc.querySelectorAll("button")].some((button) => button.textContent === "Choose for each one"), sources.length > 1);
    });
  }
});

test("a removal of more than access goes ahead when there is none to ask about, and otherwise still asks", async () => {
  const posts: unknown[] = [];
  let completed = 0;
  await withRemoval({
    removesWithoutAccess: true,
    onComplete: () => { completed += 1; },
    review: async () => ({ grants: [] }),
    end: async (input) => { posts.push(input); return completeRemoval; },
  }, async (doc) => {
    assert.equal(submitRemoval(doc).disabled, false);
    await act(async () => submitRemoval(doc).click());
    assert.deepEqual(posts, [{ action: "disconnect_client", client_id: "client", dispositions: {} }]);
    assert.equal(completed, 1);
  });
  await withRemoval({
    removesWithoutAccess: true,
    review: async () => ({ grants: [reviewGrant("one", "Calendar")] }),
    end: async () => assert.fail("nothing is answered yet"),
  }, async (doc) => {
    assert.equal(submitRemoval(doc).disabled, true);
    assert.equal(doc.querySelectorAll("input:checked").length, 0);
  });
});

const ended = (id: string, source: string, disposition: "keep" | null): ReviewGrant =>
  ({ ...reviewGrant(id, source), read_state: "revoked", effect: "record", disposition, disposition_required: disposition === null });

for (const [name, props, sent] of [
  ["an unanswered ending", { answerEnded: true }, { grant_ids: ["unanswered"], dispositions: { unanswered: "keep" } }],
  ["data the app was let keep", { deleteKept: true }, { grant_ids: ["kept"], dispositions: { kept: "delete" } }],
] as const) {
  test(`${name} is answered while the app reads again, and its new access is neither listed nor ended`, async () => {
    const posts: Parameters<ReviewProps["end"]>[0][] = [];
    let completed = 0;
    await withRemoval({
      ...props,
      review: async () => ({ grants: [reviewGrant("current", "Calendar"), ended("unanswered", "Letters", null), ended("kept", "Photos", "keep")] }),
      end: async (input) => { posts.push(input); return completeRemoval; },
      onComplete: () => { completed++; },
    }, async (doc) => {
      assert.doesNotMatch(doc.body.textContent!, /Calendar|It will no longer read:/);
      if ("answerEnded" in props) {
        assert.match(doc.body.textContent!, /It may keep what it has, also data its current access leaves out,/);
        assert.doesNotMatch(doc.body.textContent!, /can’t read anything new/);
        assert.equal(submitRemoval(doc).disabled, true, "nothing is chosen for the person");
        await act(async () => allKeep(doc).click());
      }
      await act(async () => submitRemoval(doc).click());
    });
    assert.deepEqual(posts, [{ action: "revoke", ...sent }]);
    assert.equal(completed, 1);
  });
}
