------------------------------- MODULE Move -------------------------------
(* socket-home.ts moveLocked/moveState: two app starts move one install's remote-access folder from
   `legacy` to `target` across disks. Each start may stop (crash) at any step.
   UseLock=TRUE, OldTakeover=FALSE, SharedStage=FALSE, Verify=TRUE is the design in the code: an
   exclusive lock the system frees when its holder stops, so a crash releases it and nobody ever
   removes another start's lock.
   OldTakeover=TRUE is the design before: a lock file whose holder stopped stays behind, and a start
   that saw it as stale later removes "the lock", which may by then be a live start's.
   UseLock=FALSE, SharedStage=TRUE, Verify=FALSE is the design before that. *)
EXTENDS Naturals
CONSTANTS P, UseLock, OldTakeover, SharedStage, Verify
VARIABLES legacy, target, stage, lock, pc, dead
vars == <<legacy, target, stage, lock, pc, dead>>
\* legacy, target: "whole" | "partial" | "none".  stage: the copy a start makes (one shared name, or one per start).
Slot(p) == IF SharedStage THEN "shared" ELSE p
Slots == IF SharedStage THEN {"shared"} ELSE P

Init == /\ legacy = "whole" /\ target = "none" /\ stage = [s \in Slots |-> "none"]
        /\ lock = "none" /\ pc = [p \in P |-> "idle"] /\ dead = [p \in P |-> FALSE]

Holder(p) == ~UseLock \/ lock = p
\* Lock(p): `acquireLock`. Only a free lock is taken: the system frees it when its holder stops.
\* Stages left behind by stopped starts are removed under the lock (`moveLocked`'s first loop).
Lock(p) == /\ pc[p] = "idle" /\ ~dead[p]
           /\ IF UseLock THEN lock = "none" ELSE TRUE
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
\* A start that stops frees an exclusive lock at once; in the old design its lock file stays behind.
Crash(p) == /\ pc[p] \notin {"idle", "done"} /\ ~dead[p] /\ dead' = [dead EXCEPT ![p] = TRUE]
            /\ lock' = IF lock = p /\ ~OldTakeover THEN "none" ELSE lock
            /\ UNCHANGED <<legacy, target, stage, pc>>
\* A restarted start is a new process.
Restart(p) == /\ dead[p] /\ dead' = [dead EXCEPT ![p] = FALSE] /\ pc' = [pc EXCEPT ![p] = "idle"]
              /\ lock' = (IF lock = p /\ OldTakeover THEN "stale" ELSE lock) /\ UNCHANGED <<legacy, target, stage>>
\* Old design only. Seeing a lock whose holder has stopped, then removing the lock file by its name.
\* Between the two, another start may have removed it and made its own live one: this removes that.
Observe(p) == /\ OldTakeover /\ pc[p] = "idle" /\ ~dead[p] /\ (lock = "stale" \/ (lock \in P /\ dead[lock]))
              /\ pc' = [pc EXCEPT ![p] = "saw"] /\ UNCHANGED <<legacy, target, stage, lock, dead>>
Steal(p) == /\ OldTakeover /\ pc[p] = "saw" /\ ~dead[p]
            /\ lock' = "none" /\ pc' = [pc EXCEPT ![p] = "idle"] /\ UNCHANGED <<legacy, target, stage, dead>>

Next == \E p \in P : Lock(p) \/ Read(p) \/ CopyHalf(p) \/ CopyDone(p) \/ Publish(p) \/ RemoveHalf(p) \/ RemoveDone(p) \/ Release(p) \/ Crash(p) \/ Restart(p) \/ Observe(p) \/ Steal(p)
Spec == Init /\ [][Next]_vars

\* The promise: at every instant a whole copy of the identity exists, in the original folder or at the target.
NoLoss == legacy = "whole" \/ target = "whole"
\* Only one live start is past the lock at a time (the lock is what keeps starts from clearing each
\* other's stage and from publishing over each other).
Active == {"locked", "copying", "copy2", "publish", "remove", "remove2", "release"}
MutualExclusion == ~UseLock \/ \A p, q \in P : (p /= q /\ ~dead[p] /\ ~dead[q]) => ~(pc[p] \in Active /\ pc[q] \in Active)
\* Never two identities left behind once every start has finished.
OneIdentity == (\A p \in P : pc[p] = "done") => ~(legacy /= "none" /\ target = "whole")
=============================================================================
