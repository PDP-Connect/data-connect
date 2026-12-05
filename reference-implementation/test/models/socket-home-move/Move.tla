------------------------------- MODULE Move -------------------------------
(* socket-home.ts moveLocked/moveState: two app starts move one install's remote-access folder from
   `legacy` to `target` across disks. Each start may stop (crash) at any step.
   UseLock=FALSE, SharedStage=TRUE, Verify=FALSE is the design before the fix. *)
EXTENDS Naturals
CONSTANTS P, UseLock, SharedStage, Verify
VARIABLES legacy, target, stage, lock, pc, dead
vars == <<legacy, target, stage, lock, pc, dead>>
\* legacy, target: "whole" | "partial" | "none".  stage: the copy a start makes (one shared name, or one per start).
Slot(p) == IF SharedStage THEN "shared" ELSE p
Slots == IF SharedStage THEN {"shared"} ELSE P

Init == /\ legacy = "whole" /\ target = "none" /\ stage = [s \in Slots |-> "none"]
        /\ lock = "none" /\ pc = [p \in P |-> "idle"] /\ dead = [p \in P |-> FALSE]

Holder(p) == ~UseLock \/ lock = p
\* Lock(p): `acquireLock`; a lock whose holder stopped is taken over (pid liveness). Stages left behind
\* by stopped starts are removed under the lock (`moveLocked`'s first loop).
Lock(p) == /\ pc[p] = "idle" /\ ~dead[p]
           /\ IF UseLock THEN (lock \in {"none", "stale"} \/ (lock \in P /\ dead[lock])) ELSE TRUE
           /\ lock' = IF UseLock THEN p ELSE lock
           /\ stage' = IF UseLock THEN [s \in Slots |-> "none"] ELSE stage
           /\ pc' = [pc EXCEPT ![p] = "locked"] /\ UNCHANGED <<legacy, target, dead>>
\* Read the state afresh under the lock: nothing to move, or a published copy to finish, or start copying.
Read(p) == /\ pc[p] = "locked" /\ ~dead[p] /\ Holder(p)
           /\ \/ /\ legacy = "none" /\ pc' = [pc EXCEPT ![p] = "release"] /\ UNCHANGED <<legacy, target, stage, lock, dead>>
              \/ /\ legacy /= "none" /\ target = "whole"            \* published earlier: remove the original
                 /\ pc' = [pc EXCEPT ![p] = "remove"] /\ UNCHANGED <<legacy, target, stage, lock, dead>>
              \/ /\ legacy = "whole" /\ target = "none"
                 /\ stage' = IF SharedStage THEN [s \in Slots |-> "none"] ELSE stage   \* old: `rm .incoming` first
                 /\ pc' = [pc EXCEPT ![p] = "copying"] /\ UNCHANGED <<legacy, target, lock, dead>>
CopyHalf(p) == /\ pc[p] = "copying" /\ ~dead[p] /\ stage' = [stage EXCEPT ![Slot(p)] = "partial"]
               /\ pc' = [pc EXCEPT ![p] = "copy2"] /\ UNCHANGED <<legacy, target, lock, dead>>
CopyDone(p) == /\ pc[p] = "copy2" /\ ~dead[p] /\ stage' = [stage EXCEPT ![Slot(p)] = "whole"]
               /\ pc' = [pc EXCEPT ![p] = "publish"] /\ UNCHANGED <<legacy, target, lock, dead>>
\* Publish: rename the stage to the target. Fixed design: only a verified whole stage, only when the target is free.
Publish(p) == /\ pc[p] = "publish" /\ ~dead[p]
              /\ IF Verify THEN stage[Slot(p)] = "whole" /\ target = "none" ELSE TRUE
              /\ target' = stage[Slot(p)] /\ stage' = [stage EXCEPT ![Slot(p)] = "none"]
              /\ pc' = [pc EXCEPT ![p] = "remove"] /\ UNCHANGED <<legacy, lock, dead>>
RemoveHalf(p) == /\ pc[p] = "remove" /\ ~dead[p]
                 /\ IF Verify THEN target = "whole" ELSE TRUE
                 /\ legacy' = "partial" /\ pc' = [pc EXCEPT ![p] = "remove2"] /\ UNCHANGED <<target, stage, lock, dead>>
RemoveDone(p) == /\ pc[p] = "remove2" /\ ~dead[p] /\ legacy' = "none"
                 /\ pc' = [pc EXCEPT ![p] = "release"] /\ UNCHANGED <<target, stage, lock, dead>>
Release(p) == /\ pc[p] = "release" /\ ~dead[p]
              /\ lock' = IF UseLock /\ lock = p THEN "none" ELSE lock
              /\ pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<legacy, target, stage, dead>>
Crash(p) == /\ pc[p] \notin {"idle", "done"} /\ ~dead[p] /\ dead' = [dead EXCEPT ![p] = TRUE] /\ UNCHANGED <<legacy, target, stage, lock, pc>>
\* A restarted start is a new process: the lock its old incarnation held is now held by a pid that no longer runs.
Restart(p) == /\ dead[p] /\ dead' = [dead EXCEPT ![p] = FALSE] /\ pc' = [pc EXCEPT ![p] = "idle"]
              /\ lock' = (IF lock = p THEN "stale" ELSE lock) /\ UNCHANGED <<legacy, target, stage>>

Next == \E p \in P : Lock(p) \/ Read(p) \/ CopyHalf(p) \/ CopyDone(p) \/ Publish(p) \/ RemoveHalf(p) \/ RemoveDone(p) \/ Release(p) \/ Crash(p) \/ Restart(p)
Spec == Init /\ [][Next]_vars

\* The promise: at every instant a whole copy of the identity exists, in the original folder or at the target.
NoLoss == legacy = "whole" \/ target = "whole"
\* Never two identities left behind once every start has finished.
OneIdentity == (\A p \in P : pc[p] = "done") => ~(legacy /= "none" /\ target = "whole")
=============================================================================
