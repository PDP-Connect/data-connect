// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const TRACE_LIMIT = 128;
const traceStages = new Set([
  "stamp-set", "open-sources", "open-add-list", "add-list-visible",
  "open-service", "press-add", "program-visible", "return-to-list",
  "document-stamp-match", "document-stamp-absent", "document-stamp-different",
]);

/** Record only the Add flow. Never serialize Playwright objects, URLs, headers, or DOM. */
export function startAddSourceTrace(page, { origin, servicePaths, now = () => performance.now() }) {
  const appOrigin = new URL(origin).origin;
  const routes = new Map([
    ["/", "home"],
    ["/data-sources", "sources"],
    ["/data-sources/add", "add-list"],
    ...servicePaths.map((path) => [path, "service-detail"]),
  ]);
  const startedAt = new Date().toISOString();
  const start = now();
  const events = [];
  const tracked = new WeakMap();
  let dropped = 0;
  let sequence = 0;
  let stopped = false;

  function emit(event) {
    if (stopped) return;
    if (events.length === TRACE_LIMIT) {
      events.shift();
      dropped++;
    }
    events.push({ atMs: Math.max(0, Math.round(now() - start)), ...event });
  }

  function target(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.origin !== appOrigin) return { route: "other-origin", rsc: false };
      const route = routes.get(url.pathname) ?? "other-path";
      return { route, rsc: routes.has(url.pathname) && url.searchParams.has("_rsc") };
    } catch {
      return { route: "other-path", rsc: false };
    }
  }

  function requestFrame(request) {
    // A navigation request can precede creation of its frame. Do not pretend
    // this proves main-frame navigation; the frame commit is recorded separately.
    try {
      return request.frame() === page.mainFrame() ? "main" : "child";
    } catch {
      return "unknown";
    }
  }

  const listeners = {
    request(request) {
      const resource = request.resourceType();
      const document = resource === "document" && request.isNavigationRequest();
      if (!document && resource !== "fetch" && resource !== "xhr") return;
      const frame = requestFrame(request);
      if (frame === "child") return;
      const at = target(request.url());
      if (!document && (frame !== "main" || at.route === "other-path" || at.route === "other-origin")) return;
      const verb = request.method();
      const method = verb === "GET" || verb === "POST" ? verb : "other";
      const id = ++sequence;
      const redirectFrom = tracked.get(request.redirectedFrom());
      tracked.set(request, id);
      emit({
        event: "request", id, frame, ...at, resource: document ? "document" : resource, method,
        ...(redirectFrom === undefined ? {} : { redirectFrom }),
      });
    },
    response(response) {
      const id = tracked.get(response.request());
      if (id === undefined) return;
      const status = response.status();
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        emit({ event: "response", id, status });
      }
    },
    requestfailed(request) {
      const id = tracked.get(request);
      if (id !== undefined) {
        const outcome = request.failure()?.errorText === "net::ERR_ABORTED" ? "aborted" : "failed";
        emit({ event: "request-failed", id, outcome });
      }
    },
    framenavigated(frame) {
      if (frame === page.mainFrame()) emit({ event: "main-frame-navigation", route: target(frame.url()).route });
    },
    domcontentloaded() {
      emit({ event: "document-content-loaded", route: target(page.mainFrame().url()).route });
    },
  };
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);

  return {
    mark(stage) {
      if (traceStages.has(stage)) emit({ event: "stage", stage });
    },
    stop() {
      stopped = true;
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
    },
    snapshot() {
      return { version: 1, startedAt, dropped, events: [...events] };
    },
  };
}
