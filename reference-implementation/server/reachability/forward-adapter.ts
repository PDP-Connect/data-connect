// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A shim over the relay library's `forward` (0.5.11): it turns that version's resource and events
// (url, downSince, needsAction, resume, close; change, down, back, action, halted) into the plain
// snapshot the library's next contract returns. Callers read only the snapshot. When the library
// ships the snapshot itself, this file is deleted and its callers stay as they are.
import type { ForwardAction, ForwardRoute } from "@tnunamak/gozar";

type ForwardCall = (request: {
  app: string;
  port: number;
  policy?: { accounts?: "existing-only"; lifetime?: "session" };
}) => Promise<ForwardRoute>;

export interface ForwardStep {
  disclosureRevision: string | null;
  facts: unknown[];
  id: string;
  kind: "approve" | "value" | "secret" | "external";
}

export interface ForwardSnapshot {
  address: { url: string; canChange: boolean } | null;
  app: string;
  /** The last verified address change this run saw. */
  change: { from: string; to: string; at: string } | null;
  down: { since: string; cause: string | null; retrying: boolean } | null;
  /** Fail-closed exposure: applying and unknown are never "nothing is published". */
  exposure: "none" | "applying" | "published" | "unknown";
  intent: "on" | "off";
  revision: number;
  status: "off" | "starting" | "needs-you" | "on" | "down" | "stopping" | "cleanup-unconfirmed";
  step: ForwardStep | null;
  way: { id: string } | null;
}

const stepOf = (action: ForwardAction): ForwardStep => ({
  id: action.step,
  kind:
    action.kind === "consent"
      ? "approve"
      : action.answer.type === "secret"
        ? "secret"
        : action.answer.type === "value"
          ? "value"
          : "external",
  disclosureRevision: action.disclosure?.revision ?? null,
  facts: structuredClone(action.facts ?? []),
});

export class ForwardAdapter {
  private resource: ForwardRoute | null = null;
  private current: ForwardSnapshot;
  private readonly listeners = new Set<(snapshot: ForwardSnapshot) => void>();
  private unbind: (() => void)[] = [];
  private run = 0;

  private readonly forward: ForwardCall;
  private readonly app: string;
  private readonly now: () => number;

  constructor(forward: ForwardCall, app: string, now: () => number = Date.now) {
    this.forward = forward;
    this.app = app;
    this.now = now;
    this.current = {
      app,
      revision: 0,
      intent: "off",
      status: "off",
      exposure: "none",
      address: null,
      way: null,
      step: null,
      down: null,
      change: null,
    };
  }

  snapshot(): ForwardSnapshot {
    return structuredClone(this.current);
  }

  /** The raw pending step of 0.5.11, for the one caller that checks it against a saved approval. */
  pendingAction(): ForwardAction | null {
    return this.resource?.needsAction ?? null;
  }

  on(_type: "snapshot", listener: (snapshot: ForwardSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts (or restarts) the managed run; resolves once the library has answered (published, a step, or a failure). */
  async start(port: number): Promise<void> {
    const run = ++this.run;
    const previous = this.resource;
    this.detach();
    this.publish({ intent: "on", status: "starting", exposure: "applying", down: null, step: null });
    // A halted or parked run still holds the library's one manager lease for this app.
    if (previous) {
      await previous.close().catch(() => undefined);
    }
    if (run !== this.run) {
      return;
    }
    let resource: ForwardRoute;
    try {
      resource = await this.forward({
        app: this.app,
        port,
        policy: { accounts: "existing-only", lifetime: "session" },
      });
    } catch (error) {
      if (run !== this.run) {
        return;
      }
      this.fail(
        typeof (error as { code?: string })?.code === "string" ? (error as { code: string }).code : "internal_error"
      );
      return;
    }
    if (run !== this.run) {
      await resource.close().catch(() => undefined);
      return;
    }
    this.adopt(resource);
  }

  /** Tells listeners that something the status reads beside the snapshot (the app's own check) moved. */
  touch(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  /**
   * On, but not started yet: the app's own listener is not there to publish. Exposure is unknown, not
   * none: after a crash the last run's address may still be published.
   */
  hold(): void {
    this.publish({ intent: "on", status: "starting", exposure: "unknown", down: null, step: null });
  }

  /** On, and the library could not bring it back; no retry is running. */
  fail(cause: string): void {
    this.publish({
      intent: "on",
      status: cause === "cleanup_debt" ? "cleanup-unconfirmed" : "down",
      exposure: cause === "cleanup_debt" ? "unknown" : "none",
      address: null,
      step: null,
      down: { since: new Date(this.now()).toISOString(), cause, retrying: false },
    });
  }

  async answer(stepId: string, approve: boolean): Promise<void> {
    const resource = this.resource;
    if (!resource?.needsAction || resource.needsAction.step !== stepId) {
      throw Object.assign(new Error("step_not_pending"), { code: "step_not_pending" });
    }
    this.publish({ status: "starting", exposure: "applying", step: null });
    try {
      await resource.resume({ approve });
    } catch (error) {
      const cause = (error as { code?: string })?.code ?? "internal_error";
      this.publish({
        status: "down",
        exposure: "none",
        address: null,
        down: { since: new Date(this.now()).toISOString(), cause, retrying: false },
      });
      throw error;
    }
    this.refresh();
  }

  /** The person turned it off: close and forget. Rejects with cleanup_debt when removal is unconfirmed. */
  async stop(): Promise<void> {
    this.run++;
    const resource = this.resource;
    this.detach();
    this.publish({ intent: "off", status: "stopping", exposure: "unknown", step: null });
    try {
      await resource?.close();
    } catch (error) {
      this.publish({ status: "cleanup-unconfirmed", exposure: "unknown" });
      throw error;
    }
    this.publish({ status: "off", exposure: "none", address: null, down: null, way: null });
  }

  /**
   * The app is shutting down: close the route within the deadline and keep the intent, so the next
   * start brings it back under the library's saved approval. A close that does not finish in time
   * stays owed in the library's own record and is settled by the next start.
   */
  async release(deadlineMs: number): Promise<void> {
    this.run++;
    const resource = this.resource;
    this.detach();
    if (!resource) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      resource.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    this.publish({ status: "starting", exposure: "unknown", address: null, step: null });
  }

  private adopt(resource: ForwardRoute): void {
    this.resource = resource;
    this.unbind = [
      resource.on("change", (event) =>
        this.publish({ change: { from: event.oldOrigin, to: event.newOrigin, at: event.at } }, true)
      ),
      resource.on("down", () => this.refresh()),
      resource.on("back", () => this.refresh()),
      resource.on("action", () => this.refresh()),
      resource.on("halted", (event) =>
        this.publish({
          status: "down",
          exposure: "none",
          address: null,
          down: { since: event.downSince ?? new Date(this.now()).toISOString(), cause: event.code, retrying: false },
        })
      ),
    ];
    this.refresh();
  }

  private refresh(): void {
    const resource = this.resource;
    if (!resource) {
      return;
    }
    const way = resource.provider ? { id: resource.provider.id } : this.current.way;
    if (resource.needsAction) {
      this.publish(
        { status: "needs-you", exposure: resource.url ? "published" : "none", step: stepOf(resource.needsAction), way },
        true
      );
    } else if (resource.url && !resource.downSince) {
      this.publish(
        {
          status: "on",
          exposure: "published",
          step: null,
          down: null,
          way,
          address: { url: resource.url, canChange: resource.provider?.address.stability !== "stable" },
        },
        true
      );
    } else if (resource.downSince) {
      this.publish(
        {
          status: "down",
          exposure: "unknown",
          address: null,
          step: null,
          way,
          down: { since: resource.downSince, cause: null, retrying: true },
        },
        true
      );
    }
  }

  private detach(): void {
    for (const unbind of this.unbind) {
      unbind();
    }
    this.unbind = [];
    this.resource = null;
  }

  private publish(change: Partial<ForwardSnapshot>, onlyIfChanged = false): void {
    const next = { ...this.current, ...change };
    if (
      onlyIfChanged &&
      JSON.stringify({ ...next, revision: 0 }) === JSON.stringify({ ...this.current, revision: 0 })
    ) {
      return;
    }
    this.current = { ...next, revision: this.current.revision + 1 };
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
