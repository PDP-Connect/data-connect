---- MODULE AccessLockOrder ----
\* Row-lock order for removing an app's access and rotating its refresh token (server/auth.ts).
\* Each transaction takes its row locks one at a time, waits when another transaction holds the row, and
\* releases everything at commit. Postgres ends a lock cycle by aborting one side, so the promise is that the
\* removal and the rotation never reach a state where each waits for the other: TLC reports that as a deadlock.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS RotationTarget,   \* "G": rotation spends a grant; "P": it spends a package
          RemovalOrder,     \* "new": refresh, tokens, members, package, grant; "old": package, grant, refresh, tokens, members
          Removals          \* how many removals run at once

Rows == {"R", "T", "M", "P", "G"}  \* refresh row, tokens, package members, package, grant (one row each stands for the set)

\* The rotation takes the family advisory lock (it only orders rotations, so it is not modelled), then its
\* refresh row, then the one grant or package it spends: `issuePostgresRefreshGrantAccessToken`,
\* `issuePostgresRefreshPackageAccessToken`.
RotationProgram == <<"R", RotationTarget>>

\* `endAppAccessPostgres`. The "old" order locked the package and grants first and updated the refresh rows after.
RemovalProgram == IF RemovalOrder = "new" THEN <<"R", "T", "M", "P", "G">> ELSE <<"P", "G", "R", "T", "M">>

Procs == IF Removals = 1 THEN {"rot", "rem1"} ELSE {"rot", "rem1", "rem2"}
Program(p) == IF p = "rot" THEN RotationProgram ELSE RemovalProgram

VARIABLES pc,      \* how many of its locks each transaction has taken; Len(program)+1 once it has committed
          holder   \* which transaction holds each row, or "none"

vars == <<pc, holder>>

Init == /\ pc = [p \in Procs |-> 1]
        /\ holder = [r \in Rows |-> "none"]

Held(p) == {r \in Rows : holder[r] = p}

\* The next lock in p's program is free (or p already holds it, as when two steps name one row): take it.
Acquire(p) ==
    /\ pc[p] <= Len(Program(p))
    /\ LET r == Program(p)[pc[p]] IN
         /\ holder[r] \in {"none", p}
         /\ holder' = [holder EXCEPT ![r] = p]
         /\ pc' = [pc EXCEPT ![p] = @ + 1]

\* Commit: every lock is released at once.
Commit(p) ==
    /\ pc[p] = Len(Program(p)) + 1
    /\ holder' = [r \in Rows |-> IF holder[r] = p THEN "none" ELSE holder[r]]
    /\ pc' = [pc EXCEPT ![p] = Len(Program(p)) + 2]

AllDone == \A p \in Procs : pc[p] = Len(Program(p)) + 2

Next == (\E p \in Procs : Acquire(p) \/ Commit(p)) \/ (AllDone /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK == /\ holder \in [Rows -> Procs \cup {"none"}]
          /\ \A p \in Procs : pc[p] \in 1..(Len(Program(p)) + 2)

\* A transaction that has committed holds nothing.
CommittedHoldsNothing == \A p \in Procs : pc[p] = Len(Program(p)) + 2 => Held(p) = {}

====
