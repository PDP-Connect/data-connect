// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs inside a hosted approval page, in a real browser: `hosted-mcp-picker-viewport.test.ts` reads this file and
// evaluates the one arrow function below. Plain JavaScript on purpose: the test program has no DOM types.
//
// It reads where the foot's parts really are on the screen and says what is wrong with them. The foot is, top to
// bottom: the summary line, the person's tick, the reason Allow is off (each only while the page shows it), then
// Allow and Don't allow side by side. `labels` carries the two buttons' words.
(labels) => {
  const visible = (element) => element.getClientRects().length > 0;
  const bar = document.querySelector(".hosted-ui-consent-pair");
  if (!bar) return ["the page has no decision bar"];
  const buttons = [...document.querySelectorAll("button")].filter(visible);
  const named = (words) => buttons.find((button) => (button.textContent ?? "").trim() === words);
  const allow = named(labels.allow);
  const deny = named(labels.deny);
  if (!allow || !deny) return ["Allow or Don't allow is not drawn"];
  const problems = [];
  const stack = [];
  for (const name of ["summary", "confirmation", "reason"]) {
    const element = bar.querySelector(`[data-approval-foot="${name}"]`);
    if (element && visible(element)) stack.push({ name, box: element.getBoundingClientRect() });
  }
  const allowBox = allow.getBoundingClientRect();
  const denyBox = deny.getBoundingClientRect();
  stack.push({ name: "the buttons", box: { top: Math.min(allowBox.top, denyBox.top), bottom: Math.max(allowBox.bottom, denyBox.bottom), left: allowBox.left, right: denyBox.right } });
  for (const [index, { name, box }] of stack.entries()) {
    const previous = stack[index - 1];
    if (previous && box.top < previous.box.bottom - 1) problems.push(`${name} starts at ${Math.round(box.top)}px, above the end of ${previous.name} at ${Math.round(previous.box.bottom)}px`);
    if (box.left < -0.5 || box.right > innerWidth + 0.5) problems.push(`${name} reaches outside the window`);
  }
  // Both buttons are one pair under the rest: one row, Allow first. (A window narrower than 18rem stacks them on purpose.)
  if (innerWidth >= 288) {
    if (Math.abs(allowBox.top - denyBox.top) > 1) problems.push(`Allow is at ${Math.round(allowBox.top)}px and Don't allow at ${Math.round(denyBox.top)}px: they are not on one row`);
    if (allowBox.right > denyBox.left + 1) problems.push("Allow is not to the left of Don't allow");
  }
  return problems;
}
