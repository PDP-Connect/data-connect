// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A page and its loading state each draw their own account menu, so the menu a person opened while
// the page loaded is taken away, and a closed one is put in its place. This script opens the new one
// in the same step, before the browser paints.
//
// It arrives with the document because React never runs on the loading state of a first load: that
// copy is plain HTML until the page replaces it.
const keepAccountMenuOpen = `
(() => {
  const selector = "details[data-account-menu]";
  const menusIn = (nodes) => [...nodes].flatMap((node) =>
    node instanceof Element ? [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)] : []);
  let page = location.pathname;
  new MutationObserver((changes) => {
    const samePage = page === location.pathname;
    page = location.pathname;
    // Going to another page closes the menu, as it always has.
    if (!samePage) return;
    const opened = changes.flatMap((change) => menusIn(change.removedNodes)).filter((menu) => menu.open && !menu.isConnected);
    if (opened.length === 0) return;
    for (const menu of changes.flatMap((change) => menusIn(change.addedNodes))) {
      // The phone's header and the sidebar each have a menu. Their class tells them apart.
      if (opened.some((old) => old.className === menu.className)) menu.open = true;
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
`;

export function AccountMenuScript() {
  return <script dangerouslySetInnerHTML={{ __html: keepAccountMenuOpen }} />;
}
