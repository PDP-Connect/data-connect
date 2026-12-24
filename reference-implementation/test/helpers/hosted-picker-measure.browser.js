// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs inside the hosted approval page, in a real browser: `hosted-mcp-picker-viewport.test.ts`
// reads this file and evaluates the one arrow function below. Plain JavaScript on purpose: the test
// program has no DOM types, and the browser has no TypeScript helpers.
//
// `options.top`: also report the length heading and the keep sentence if the first screen hides them.
// `options.reach`: also scroll the page, and report every stop where Allow can be pressed but the
// length is in view neither as the chosen row nor in the bar's summary line.
// Always: scroll to each terms sentence and report those that are covered or off the screen, and
// measure the pinned bar.
(options) => {
  const read = (element) => (element.textContent ?? "").replace(/\s+/gu, " ").trim();
  const visible = (element) => element.getClientRects().length > 0;
  const pinned = (element) => ["fixed", "sticky"].includes(getComputedStyle(element).position);
  const pinnedBars = () => [...document.querySelectorAll("body *")].filter((element) => visible(element) && pinned(element));
  const allow = document.querySelector('button[name="decision"][value="allow"]');
  if (!allow) throw new Error("no Allow button");
  const bar = allow.closest(".hosted-ui-consent-pair") ?? allow.parentElement;
  if (!bar) throw new Error("no decision bar");
  const scroller = document.querySelector(".hosted-ui-picker-scroll");
  const scrollers = [scroller, document.scrollingElement].filter(Boolean);
  const terms = () => [
    ...document.querySelectorAll(".hosted-ui-consent-after p, .hosted-ui-picker-duration [data-approval-duration-choice], [data-hosted-approval-duration]"),
  ].filter(visible);
  const inView = (element) => {
    const box = element.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth) return false;
    const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    return Boolean(hit && element.contains(hit));
  };
  const facts = { covered: [], hiddenAtTop: [], noLength: [], pinnedHeight: 0, pinnedOverflow: false };
  const barBox = bar.getBoundingClientRect();
  facts.pinnedHeight = Math.round(barBox.height);
  facts.pinnedOverflow = bar.scrollHeight > bar.clientHeight + 1 || bar.scrollWidth > bar.clientWidth + 1;

  // What the owner is promised before choosing: the length, and what the app may keep. Both sit on the first screen.
  if (options.top) {
    const first = [...document.querySelectorAll(".hosted-ui-picker-duration h2, .hosted-ui-approval-copies p:first-child")];
    if (first.length !== 2) throw new Error(`expected the length heading and the keep sentence, found ${first.length}`);
    for (const element of first) if (!inView(element)) facts.hiddenAtTop.push(read(element));
  }

  // Scroll to each terms sentence: it must come into view with nothing pinned over it.
  for (const element of terms()) {
    element.scrollIntoView({ block: "center" });
    const box = element.getBoundingClientRect();
    const over = pinnedBars().some((overlay) => {
      if (overlay.contains(element)) return false;
      const other = overlay.getBoundingClientRect();
      return box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
    });
    if (over || !inView(element)) facts.covered.push(read(element));
  }

  if (options.reach) {
    const chosen = document.querySelector('input[name="grant_duration"]:checked');
    const words = chosen?.closest("label")?.querySelector(".hosted-ui-access-mode-label")?.textContent?.trim() ?? "";
    const stops = new Set();
    for (const target of scrollers) {
      const limit = target.scrollHeight - target.clientHeight;
      for (let top = 0; top <= limit; top += 80) stops.add(top);
      stops.add(limit);
    }
    for (const top of [...stops].sort((a, b) => a - b)) {
      for (const target of scrollers) target.scrollTop = Math.min(top, target.scrollHeight - target.clientHeight);
      const press = allow.getBoundingClientRect();
      const inReach = !allow.disabled && press.top >= 0 && press.bottom <= innerHeight && inView(allow);
      if (!inReach) continue;
      const row = chosen?.closest("label") ?? null;
      const showsRow = Boolean(row && inView(row));
      const summary = bar.querySelector("[data-approval-summary]");
      const sentence = document.querySelector("[data-hosted-approval-duration]");
      // A picked day: the line under the lengths no longer repeats the date (the field holds it), so the bar must name that day.
      const day = document.querySelector("input.hosted-ui-end-date")?.value ?? "";
      const pickedDay = /^\d{4}-\d{2}-\d{2}$/u.test(day) && !/\d/u.test(sentence ? read(sentence) : "")
        ? new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" }).format(new Date(`${day}T00:00:00Z`)).replace(/\s+/gu, " ").toLowerCase()
        : "";
      const phrase = pickedDay || (sentence ? read(sentence).replace(/\.$/u, "").toLowerCase() : "");
      const inBar = Boolean(summary && visible(summary) && phrase && read(summary).toLowerCase().includes(phrase));
      if (!(showsRow || inBar) && facts.noLength.length < 3) {
        facts.noLength.push(`scrolled ${top}px, "${words}": Allow is in reach and the length is not in view (bar says: "${summary ? read(summary) : ""}")`);
      }
    }
  }
  return facts;
}
