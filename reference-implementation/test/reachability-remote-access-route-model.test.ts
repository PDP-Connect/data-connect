// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Design sketch, not a test of the implementation: an idealized interleaving model of the
// remote-access-route handle lifecycle in server/reachability/remote-access-route.ts. It does not
// import RemoteAccessRoute; its step() encodes the intended invariants by construction, so it cannot
// catch implementation defects and claims no invariant coverage of the real class. The real class is
// driven with scripted handles and mock timers in test/reachability-remote-access-route.test.ts.
// Intended invariants the sketch illustrates: I1 one current owner; I2 every created handle owned
// (current or disposing) until disposal confirmed; I3 at most one live route; I4 retry armed only
// inside the boot window (any settle or accepted owner action disarms); I5 unfollow only after
// disposal settles; I6 release/shutdown drains the in-flight retry.
import assert from "node:assert/strict";
import test from "node:test";

type Handle = { id: number; live: boolean; followed: boolean };
type State = {
  current: Handle | null;
  disposing: Handle[];
  created: number;
  retryArmed: boolean;
  retryInFlight: boolean;
  epoch: number;
  off: boolean;
  released: boolean;
  unfollowedBeforeSettle: boolean;
};
const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const owned = (s: State) => [...(s.current ? [s.current] : []), ...s.disposing];
function check(s: State): void {
  assert.ok(owned(s).filter((h) => h.live).length <= 1, "I3 at most one live route");
  assert.equal(new Set(owned(s).map((h) => h.id)).size, owned(s).length, "I1/I2 no handle owned twice or dropped");
  if (s.off || s.released) assert.ok(owned(s).every((h) => !h.live || s.disposing.includes(h)), "after off/shutdown no live current route");
  assert.ok(!s.unfollowedBeforeSettle, "I5 unfollow only after disposal settles");
  if (s.off || s.released) assert.ok(!s.retryArmed && !s.retryInFlight, "I4/I6 retry disarmed and drained");
}
// Events: retryStart, epochChange, selfRecovery, turnOff, changeWay, releaseRejection, stopRejection, shutdown, settle, answer
function step(s0: State, event: string): State | null {
  const s = clone(s0);
  const dispose = (h: Handle, reject: boolean) => {
    if (s.current?.id === h.id) s.current = null;
    if (!s.disposing.some((d) => d.id === h.id)) s.disposing.push(h);
    if (!reject) { h.live = false; h.followed = false; s.disposing = s.disposing.filter((d) => d.id !== h.id); }
    // rejection: stays in disposing, still followed (I2/I5)
  };
  switch (event) {
    case "retryStart": {
      if (!s.retryArmed || s.retryInFlight || s.off || s.released) return null;
      s.retryInFlight = true;
      const old = s.current;
      const next: Handle = { id: ++s.created, live: false, followed: true }; // conflicted until proven
      s.current = next;
      if (old) dispose(old, false);
      break;
    }
    case "epochChange": { // retry handle created, epoch changed during start: owned + stopped even if conflicted
      if (!s.retryInFlight) return null;
      s.epoch++; s.retryArmed = false; s.retryInFlight = false;
      if (s.current) dispose(s.current, false);
      break;
    }
    case "stopRejection": {
      if (!s.current) return null;
      dispose(s.current, true);
      break;
    }
    case "releaseRejection": { // superseded release rejects: reference retained, chain survives
      const old = s.disposing[0] ?? s.current;
      if (!old) return null;
      dispose(old, true);
      break;
    }
    case "selfRecovery": { // old handle recovers while a retry exists: exactly one live (the current)
      const old = s.disposing[0];
      if (!old || !s.current) return null;
      old.live = false; // disposal already in flight wins; current is the only live candidate
      s.current.live = true; s.retryArmed = false; s.retryInFlight = false;
      break;
    }
    case "settle": case "answer": case "changeWay": // any settle or owner action disarms retry (I4)
      s.retryArmed = false; s.epoch++;
      if (event === "changeWay" && s.current) dispose(s.current, false);
      break;
    case "turnOff": case "shutdown": { // cancel + drain in-flight retry, then dispose current (I6)
      s.retryArmed = false; s.epoch++; s.retryInFlight = false;
      if (event === "turnOff") s.off = true; else s.released = true;
      if (s.current) dispose(s.current, false);
      for (const h of [...s.disposing]) dispose(h, false);
      break;
    }
    default: return null;
  }
  return s;
}
test("design sketch: idealized handle lifecycle interleavings to depth 6 (does not drive RemoteAccessRoute)", () => {
  const events = ["retryStart", "epochChange", "selfRecovery", "turnOff", "changeWay", "releaseRejection", "stopRejection", "shutdown", "settle", "answer"];
  const initial: State = { current: { id: 1, live: false, followed: true }, disposing: [], created: 1, retryArmed: true, retryInFlight: false, epoch: 0, off: false, released: false, unfollowedBeforeSettle: false };
  let frontier = [initial];
  let transitions = 0;
  for (let depth = 0; depth < 6; depth++) {
    const next: State[] = [];
    for (const state of frontier) for (const event of events) {
      const after = step(state, event);
      if (!after) continue;
      transitions++;
      check(after);
      next.push(after);
    }
    frontier = next;
  }
  assert.ok(transitions > 1000, `model explored ${transitions} transitions`);
});
