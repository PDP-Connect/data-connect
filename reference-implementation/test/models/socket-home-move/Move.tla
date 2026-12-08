------------------------------- MODULE Move -------------------------------
(* socket-home.ts moveLocked/moveState: two app starts move one install's remote-access folder from
   `legacy` to `target` across disks. Each start may stop (crash) at any step.
   The earlier folder is first renamed into `custody` (one atomic step, `take`): the copy is made from it, the
   home is recorded once the copy is published, and only then is the custody folder removed. A move that stopped
   is never undone by renaming back: a later start resumes from the custody folder (`Read`).
   UseLock=TRUE, OldTakeover=FALSE, SharedStage=FALSE, Verify=TRUE is the design in the code: an
   exclusive lock the system frees when its holder stops, so a crash releases it and nobody ever
   removes another start's lock.
   OldTakeover=TRUE is the design before: a lock file whose holder stopped stays behind, and a start
   that saw it as stale later removes "the lock", which may by then be a live start's.
   UseLock=FALSE, SharedStage=TRUE, Verify=FALSE is the design before that. *)
EXTENDS Naturals
CONSTANTS P, UseLock, OldTakeover, SharedStage, Verify
VARIABLES legacy, custody, target, stage, lock, record, pc, dead
vars == <<legacy, custody, target, stage, lock, record, pc, dead>>
\* legacy, custody, target: "whole" | "partial" | "none". record: the home is recorded.  stage: the copy a start makes (one shared name, or one per start).
Slot(p) == IF SharedStage THEN "shared" ELSE p
Slots == IF SharedStage THEN {"shared"} ELSE P

Init == /\ legacy = "whole" /\ custody = "none" /\ target = "none" /\ stage = [s \in Slots |-> "none"]
        /\ lock = "none" /\ record = FALSE /\ pc = [p \in P |-> "idle"] /\ dead = [p \in P |-> FALSE]

Holder(p) == ~UseLock \/ lock = p
\* Lock(p): `acquireLock`. Only a free lock is taken: the system frees it when its holder stops.
\* Stages left behind by stopped starts are removed under the lock (`moveLocked`'s first loop).
Lock(p) == /\ pc[p] = "idle" /\ ~dead[p]
           /\ IF UseLock THEN lock = "none" ELSE TRUE
           /\ lock' = IF UseLock THEN p ELSE lock
           /\ stage' = IF UseLock THEN [s \in Slots |-> "none"] ELSE stage
           /\ pc' = [pc EXCEPT ![p] = "locked"] /\ UNCHANGED <<legacy, custody, target, record, dead>>
\* Read the state afresh under the lock: nothing to move, or a published copy to record, or a move to resume from
\* custody, or a move to begin. (A published copy is adopted only when the marker proves it is the copy this move
\* made; a copy that is not proved is a refusal, which changes nothing and is not modelled: see README.)
Read(p) == /\ pc[p] = "locked" /\ ~dead[p] /\ Holder(p)
           /\ \/ /\ legacy = "none" /\ custody = "none" /\ pc' = [pc EXCEPT ![p] = "release"] /\ UNCHANGED <<legacy, custody, target, stage, lock, record, dead>>
              \/ /\ custody = "whole" /\ target = "whole"          \* published earlier: record it, then remove the custody folder
                 /\ pc' = [pc EXCEPT ![p] = "record"] /\ UNCHANGED <<legacy, custody, target, stage, lock, record, dead>>
              \/ /\ custody = "whole" /\ target = "none"          \* stopped before it published: resume from custody, nothing is renamed back
                 /\ stage' = IF SharedStage THEN [s \in Slots |-> "none"] ELSE stage
                 /\ pc' = [pc EXCEPT ![p] = "copying"] /\ UNCHANGED <<legacy, custody, target, lock, record, dead>>
              \/ /\ legacy = "whole" /\ custody = "none" /\ target = "none"
                 /\ pc' = [pc EXCEPT ![p] = "take"] /\ UNCHANGED <<legacy, custody, target, stage, lock, record, dead>>
\* Take custody: rename the earlier folder to a name beside it. One atomic step.
Take(p) == /\ pc[p] = "take" /\ ~dead[p] /\ legacy = "whole" /\ legacy' = "none" /\ custody' = legacy
           /\ stage' = IF SharedStage THEN [s \in Slots |-> "none"] ELSE stage
           /\ pc' = [pc EXCEPT ![p] = "copying"] /\ UNCHANGED <<target, lock, record, dead>>
CopyHalf(p) == /\ pc[p] = "copying" /\ ~dead[p] /\ stage' = [stage EXCEPT ![Slot(p)] = "partial"]
               /\ pc' = [pc EXCEPT ![p] = "copy2"] /\ UNCHANGED <<legacy, custody, target, lock, record, dead>>
CopyDone(p) == /\ pc[p] = "copy2" /\ ~dead[p] /\ stage' = [stage EXCEPT ![Slot(p)] = "whole"]
               /\ pc' = [pc EXCEPT ![p] = "publish"] /\ UNCHANGED <<legacy, custody, target, lock, record, dead>>
\* Publish: rename the stage to the target. Fixed design: only a verified whole stage, only when the target is free.
Publish(p) == /\ pc[p] = "publish" /\ ~dead[p]
              /\ IF Verify THEN stage[Slot(p)] = "whole" /\ target = "none" ELSE TRUE
              /\ target' = stage[Slot(p)] /\ stage' = [stage EXCEPT ![Slot(p)] = "none"]
              /\ pc' = [pc EXCEPT ![p] = "record"] /\ UNCHANGED <<legacy, custody, lock, record, dead>>
\* Record the home. In the code this and the removal are a second hold of the lock by the same start: here they
\* continue the first, which only removes interleavings where another start runs between (that start reads the
\* published state, which `Read` covers after a crash).
Record(p) == /\ pc[p] = "record" /\ ~dead[p] /\ record' = TRUE
             /\ pc' = [pc EXCEPT ![p] = "remove"] /\ UNCHANGED <<legacy, custody, target, stage, lock, dead>>
\* Remove the custody folder: only after the home is recorded (the fixed design); the old design removed the original unchecked.
RemoveHalf(p) == /\ pc[p] = "remove" /\ ~dead[p]
                 /\ IF Verify THEN target = "whole" /\ record ELSE TRUE
                 /\ custody' = "partial" /\ pc' = [pc EXCEPT ![p] = "remove2"] /\ UNCHANGED <<legacy, target, stage, lock, record, dead>>
RemoveDone(p) == /\ pc[p] = "remove2" /\ ~dead[p] /\ custody' = "none"
                 /\ pc' = [pc EXCEPT ![p] = "release"] /\ UNCHANGED <<legacy, target, stage, lock, record, dead>>
Release(p) == /\ pc[p] = "release" /\ ~dead[p]
              /\ lock' = IF UseLock /\ lock = p THEN "none" ELSE lock
              /\ pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<legacy, custody, target, stage, record, dead>>
\* A start that stops frees an exclusive lock at once; in the old design its lock file stays behind.
Crash(p) == /\ pc[p] \notin {"idle", "done"} /\ ~dead[p] /\ dead' = [dead EXCEPT ![p] = TRUE]
            /\ lock' = IF lock = p /\ ~OldTakeover THEN "none" ELSE lock
            /\ UNCHANGED <<legacy, custody, target, stage, record, pc>>
\* A restarted start is a new process.
Restart(p) == /\ dead[p] /\ dead' = [dead EXCEPT ![p] = FALSE] /\ pc' = [pc EXCEPT ![p] = "idle"]
              /\ lock' = (IF lock = p /\ OldTakeover THEN "stale" ELSE lock) /\ UNCHANGED <<legacy, custody, target, stage, record>>
\* Old design only. Seeing a lock whose holder has stopped, then removing the lock file by its name.
\* Between the two, another start may have removed it and made its own live one: this removes that.
Observe(p) == /\ OldTakeover /\ pc[p] = "idle" /\ ~dead[p] /\ (lock = "stale" \/ (lock \in P /\ dead[lock]))
              /\ pc' = [pc EXCEPT ![p] = "saw"] /\ UNCHANGED <<legacy, custody, target, stage, lock, record, dead>>
Steal(p) == /\ OldTakeover /\ pc[p] = "saw" /\ ~dead[p]
            /\ lock' = "none" /\ pc' = [pc EXCEPT ![p] = "idle"] /\ UNCHANGED <<legacy, custody, target, stage, record, dead>>

Next == \E p \in P : Lock(p) \/ Read(p) \/ Take(p) \/ CopyHalf(p) \/ CopyDone(p) \/ Publish(p) \/ Record(p) \/ RemoveHalf(p) \/ RemoveDone(p) \/ Release(p) \/ Crash(p) \/ Restart(p) \/ Observe(p) \/ Steal(p)
Spec == Init /\ [][Next]_vars

\* The promise: at every instant a whole copy of the identity exists: the original folder (at its path or in custody)
\* or the target.
NoLoss == legacy = "whole" \/ custody = "whole" \/ target = "whole"
\* The custody folder is touched only after the home is recorded, and only when the published copy is whole.
RemovedAfterRecord == custody = "partial" => (record /\ target = "whole")
\* Only one live start is past the lock at a time (the lock is what keeps starts from clearing each
\* other's stage and from publishing over each other).
Active == {"locked", "take", "copying", "copy2", "publish", "record", "remove", "remove2", "release"}
MutualExclusion == ~UseLock \/ \A p, q \in P : (p /= q /\ ~dead[p] /\ ~dead[q]) => ~(pc[p] \in Active /\ pc[q] \in Active)
\* Never two identities left behind once every start has finished.
OneIdentity == (\A p \in P : pc[p] = "done") => ~((legacy /= "none" \/ custody /= "none") /\ target = "whole")
=============================================================================
