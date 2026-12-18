// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The three small scripts of the example route (page.tsx; FOLLOW_THEME is in the route's layout.tsx, in the head). The page is complete without them: with scripts off the example
// is the app's page as built, from its top. Each only moves where the page is looked at.

/** Opened on its own, not in the main page's frame: go to the section it is the example for. The page is no request, so it is not left open as one. */
export const LEAVE_UNFRAMED = `(function(){try{if(window.top===window.self)location.replace("/#trust")}catch(e){}})()`;

/**
 * Start at the group named `label`, so the frame opens on its tick boxes with the Allow bar below: the app's page scrolls inside its own
 * body (the bar stays at the foot), puts the group after three others and has no address for it, so the group is found by its heading and
 * the nearest ancestor that scrolls is moved (the browser stops at the end, which leaves the bar at the foot). The page only gets that
 * scrolling body once it has started in the browser, so it is tried again until it takes, and once the fonts and the page have settled.
 * When the page under the group is shorter than the frame, the browser stops short and a line of the group before is left cut at the top:
 * the frame is then made that much shorter (the two sizes .site-approval reads in site.css), so the group's heading is the first line shown.
 */
export const startAt = (label: string): string =>
  `(function(){var label=${JSON.stringify(label)},n=0,fits=0;function go(){var h=document.querySelectorAll("h2");for(var i=0;i<h.length;i++){if(h[i].textContent.trim()===label){var s=h[i].closest("section")||h[i],p=s.parentElement;while(p&&!(p.scrollHeight>p.clientHeight&&/auto|scroll/.test(getComputedStyle(p).overflowY)))p=p.parentElement;if(!p)return false;var off=function(){return s.getBoundingClientRect().top-p.getBoundingClientRect().top};p.scrollTop+=off();var d=Math.ceil(off()),f=window.frameElement,b=f&&f.parentElement;if(d>1&&b&&fits++<5){var t=Math.round(parseFloat(getComputedStyle(f).height))-d;if(t>=420){b.style.setProperty("--site-approval-height",String(t));b.style.setProperty("--site-approval-box-height",t+"px");requestAnimationFrame(go)}}return true}}return false}function again(){if(!go()&&n++<40)setTimeout(again,100)}again();addEventListener("load",go);if(document.fonts)document.fonts.ready.then(go)})()`;

/**
 * Keep the frame in the theme of the page around it: the main page's switch (and the system, when the visitor has made no choice) changes that
 * page's `data-theme`, and the frame takes it from there. The frame is the page's own origin, so the page around it can be read. The app's page
 * is dark by three things on <html> that its theme provider (next-themes, in the app's root layout) sets together: `data-theme`, a `dark` or `light`
 * class, and the `color-scheme` the browser draws its own controls by (a tick box is drawn light until that says dark). This sets the same three.
 * It runs in the head (layout.tsx), before the page is drawn.
 */
export const FOLLOW_THEME = `(function(){var root=document.documentElement,o;try{o=window.parent.document.documentElement}catch(e){return}function set(){var t=o.dataset.theme;if(t!=="dark"&&t!=="light")return;root.dataset.theme=t;root.classList.remove("dark","light");root.classList.add(t);root.style.colorScheme=t}set();new MutationObserver(set).observe(o,{attributes:true,attributeFilter:["data-theme"]})})()`;
