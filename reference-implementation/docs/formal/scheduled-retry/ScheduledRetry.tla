\* Copyright The PDP-Connect Contributors
\* SPDX-License-Identifier: Apache-2.0
--------------------------- MODULE ScheduledRetry ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Writers, Recheck, MaxChanges
VARIABLES pc, stale, slot, enabled, online, legacy, changes, badStart
vars == <<pc, stale, slot, enabled, online, legacy, changes, badStart>>

\* One source. "due" includes completed ordinary failures whose wait ended.
\* "held" is the existing exclusive active-run row, not a retry claim.
\* Read = planDailySlot. Acquire = direct or managed active-run lease.
\* Claim and Admit = claimRetry's reserveDailySlot and admitAutomaticStart.
\* Release = executor cleanup. Stop and Boot = discard work and reread storage.
At(p) == {w \in Writers : pc[w] = p}
Owners == {w \in Writers : pc[w] \in {"held","writeError","claimed","started"}}
Idle == [w \in Writers |-> "idle"]
Init == /\ pc = Idle /\ stale = {} /\ slot = "due" /\ enabled = TRUE /\ online = TRUE
        /\ legacy = FALSE /\ changes = 0 /\ badStart = FALSE

\* A tick reads the generation and latest failure. A browser wait stutters
\* here. Two ready writers may hold the same snapshot.
Read(w) ==
  /\ online /\ enabled /\ slot = "due" /\ pc[w] = "idle"
  /\ pc' = [pc EXCEPT ![w] = "ready"] /\ stale' = stale \ {w}
  /\ UNCHANGED <<slot,enabled,online,legacy,changes,badStart>>

\* Either executor has acquired the source's active-run row. A changed
\* schedule or a newer result drops the reader instead.
Acquire(w) ==
  /\ pc[w] = "ready" /\ Owners = {}
  /\ pc' = [pc EXCEPT ![w] = IF w \in stale \/ slot # "due" THEN "idle" ELSE "held"]
  /\ UNCHANGED <<stale,slot,enabled,online,legacy,changes,badStart>>

\* reserveDailySlot. A successful write fences all older snapshots.
Claim(w) ==
  /\ pc[w] = "held" /\ slot = "due"
  /\ pc' = [pc EXCEPT ![w] = "claimed"] /\ slot' = "claimed"
  /\ stale' = stale \cup At("ready")
  /\ UNCHANGED <<enabled,online,legacy,changes,badStart>>

\* Failed conditional write, before commit. No connector or history row.
WriteFails(w) ==
  /\ pc[w] = "held" /\ changes < MaxChanges
  /\ pc' = [pc EXCEPT ![w] = "writeError"] /\ changes' = changes + 1
  /\ UNCHANGED <<stale,slot,enabled,online,legacy,badStart>>

\* Final admission after the write. Recheck=FALSE is the reviewed bug.
Admit(w) ==
  /\ pc[w] = "claimed"
  /\ LET invalid == ~enabled \/ w \in stale
         start == ~Recheck \/ ~invalid
     IN /\ pc' = [pc EXCEPT ![w] = IF start THEN "started" ELSE "idle"]
        /\ badStart' = (badStart \/ (start /\ invalid))
  /\ UNCHANGED <<slot,stale,enabled,online,legacy,changes>>

\* Release on no-start, success, or ordinary failure. The old release
\* spends its one remaining retry on a completed failure.
Release(w) ==
  /\ pc[w] \in {"started","writeError"}
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ IF pc[w] = "writeError" THEN slot' = slot
     ELSE slot' \in {"finished", IF legacy THEN "exhausted" ELSE "failed"}
  /\ UNCHANGED <<stale,enabled,online,legacy,changes,badStart>>

\* Time passes while no run holds the source. Interrupted claims keep
\* their number. The previous release cannot replace an interrupted claim.
Elapsed ==
  /\ online /\ Owners = {} /\ slot \in {"claimed","failed"}
  /\ slot' = IF legacy /\ slot = "claimed" THEN "exhausted" ELSE "due"
  /\ UNCHANGED <<pc,stale,enabled,online,legacy,changes,badStart>>

\* A pause, resume or edit changes the generation, including during Claim.
Edit ==
  /\ online /\ changes < MaxChanges /\ changes' = changes + 1
  /\ enabled' \in BOOLEAN /\ stale' = Writers
  /\ UNCHANGED <<pc,slot,online,legacy,badStart>>

\* Stop can interrupt every phase. Boot fences the previous process.
Stop ==
  /\ online /\ changes < MaxChanges /\ changes' = changes + 1
  /\ online' = FALSE /\ pc' = Idle /\ stale' = {}
  /\ UNCHANGED <<slot,enabled,legacy,badStart>>
Boot ==
  /\ ~online /\ online' = TRUE /\ legacy' \in {legacy, TRUE}
  /\ UNCHANGED <<pc,stale,slot,enabled,changes,badStart>>

Work == Elapsed \/ Boot \/ (\E w \in Writers : Read(w) \/ Acquire(w) \/ Claim(w) \/ Admit(w) \/ Release(w))
Next == Work \/ Edit \/ Stop \/ (\E w \in Writers : WriteFails(w))
Spec == Init /\ [][Next]_vars /\ WF_vars(Work)

TypeOK == /\ pc \in [Writers -> {"idle","ready","held","writeError","claimed","started"}]
          /\ stale \subseteq Writers /\ changes \in 0..MaxChanges
          /\ slot \in {"due","claimed","failed","finished","exhausted"}
          /\ enabled \in BOOLEAN /\ online \in BOOLEAN /\ legacy \in BOOLEAN /\ badStart \in BOOLEAN
OneRun == Cardinality(At("started")) <= 1
CurrentSchedule == ~badStart
FailedWriteKeepsRetry == At("writeError") # {} => (slot = "due" /\ At("started") = {})
RetryContinues == slot = "exhausted" => legacy
EventuallyStarts == (enabled /\ online /\ slot = "due" /\ ~legacy)
                     ~> (At("started") # {} \/ ~enabled \/ legacy)
=============================================================================
