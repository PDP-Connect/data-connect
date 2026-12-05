// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { jumpToSourceList } from "./consent-jump.ts";

function page(body: string) {
  const dom = new JSDOM(`<body>${body}</body>`);
  // jsdom has no layout, so it has no scrolling; the test only records the call.
  const scrolled: Element[] = [];
  Object.assign(dom.window.Element.prototype, { scrollIntoView(this: Element) { scrolled.push(this); } });
  const click = () => {
    const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
    dom.window.document.addEventListener("click", (e) => jumpToSourceList(e, "list", dom.window.document), { once: true });
    return { followed: dom.window.document.querySelector("a")!.dispatchEvent(event) };
  };
  return { document: dom.window.document, scrolled, click };
}

const hint = '<a href="#list">Tick at least one data source.</a>';

test("the hint puts the keyboard on the first source that can be ticked", () => {
  const { document, scrolled, click } = page(`${hint}<section id="list" tabindex="-1">
    <input type="checkbox" id="a" disabled /><input type="checkbox" id="b" /><input type="checkbox" id="c" /></section>`);
  assert.equal(click().followed, false, "the page took the click");
  assert.equal(document.activeElement?.id, "b", "not the disabled first one");
  assert.equal(scrolled.at(0)?.id, "list");
});

test("a source in a filtered-out group is not a place to focus", () => {
  const { document, click } = page(`${hint}<section id="list" tabindex="-1">
    <div hidden><input type="checkbox" id="a" /></div><input type="checkbox" id="b" /></section>`);
  click();
  assert.equal(document.activeElement?.id, "b");
});

test("with nothing to tick, focus goes to the list itself", () => {
  const { document, click } = page(`${hint}<section id="list" tabindex="-1"><input type="checkbox" id="a" disabled /></section>`);
  assert.equal(click().followed, false);
  assert.equal(document.activeElement?.id, "list");
});

test("with no list on the page, the click is left alone and the link keeps its jump", () => {
  const { document, scrolled, click } = page(hint);
  assert.equal(click().followed, true, "the click was not cancelled");
  assert.equal(scrolled.length, 0);
  assert.equal(document.activeElement, document.body);
});

test("a source inside a disabled fieldset is not a place to focus", () => {
  const { document, click } = page(`${hint}<section id="list" tabindex="-1">
    <fieldset disabled><input type="checkbox" id="a" /></fieldset><input type="checkbox" id="b" /></section>`);
  click();
  assert.equal(document.activeElement?.id, "b");
});
