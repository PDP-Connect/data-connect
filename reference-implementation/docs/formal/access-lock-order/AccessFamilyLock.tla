---- MODULE AccessFamilyLock ----
\* A rotation publishes a successor refresh row while a removal is waiting (server/auth.ts).
\* Postgres READ COMMITTED: a statement that locks rows sees the rows committed when it started. A removal that
\* waits on rotation A's row wakes after A commits, but its snapshot has not got A's successor R1. Rotation B
\* (of R1) then holds R1 and waits for the grant, while the removal holds the grant and its later UPDATE (fresh
\* snapshot) needs R1: a lock cycle. The family advisory lock is the fix: rotation takes it before its refresh row, and
\* removal takes it before any row, so no rotation of the family is in flight while the removal's snapshot is read.
EXTENDS Naturals

CONSTANT UseFamilyLock   \* TRUE: removal takes the family advisory lock first (the code now); FALSE: it did not

Rows == {"F", "R0", "R1", "G"}  \* family advisory lock, refresh row R0, its successor R1, the grant (or package)
Procs == {"rotA", "rotB", "rem"}

VARIABLES holder,  \* which transaction holds each row, or "none"
          pc,      \* each transaction's step; the last value is "committed"
          succ,    \* R1 is published (rotation A committed)
          seen     \* removal's snapshot included R1

vars == <<holder, pc, succ, seen>>

Final(p) == IF p = "rem" THEN 6 ELSE 4
Free(r, p) == holder[r] \in {"none", p}
Take(r, p) == holder' = [holder EXCEPT ![r] = p]
Step(p) == pc' = [pc EXCEPT ![p] = @ + 1]

Init == /\ holder = [r \in Rows |-> "none"]
        /\ pc = [p \in Procs |-> 0]
        /\ succ = FALSE
        /\ seen = FALSE

\* Rotation: family lock, its refresh row, the grant, commit (publishing the successor if it is A).
\* B can only start once the successor exists.
Rot(p, row) ==
    \/ /\ pc[p] = 0 /\ (p = "rotA" \/ succ) /\ Free("F", p) /\ Take("F", p) /\ Step(p) /\ UNCHANGED <<succ, seen>>
    \/ /\ pc[p] = 1 /\ Free(row, p) /\ Take(row, p) /\ Step(p) /\ UNCHANGED <<succ, seen>>
    \/ /\ pc[p] = 2 /\ Free("G", p) /\ Take("G", p) /\ Step(p) /\ UNCHANGED <<succ, seen>>
    \/ /\ pc[p] = 3
       /\ holder' = [r \in Rows |-> IF holder[r] = p THEN "none" ELSE holder[r]]
       /\ Step(p)
       /\ succ' = (succ \/ p = "rotA")
       /\ UNCHANGED seen

\* Removal: family lock (if used), read the active refresh rows (snapshot), lock R0, lock R1 if the snapshot had it,
\* lock the grant, then UPDATE the refresh rows with a fresh snapshot (R1 now if it is published), commit.
Rem ==
    \/ /\ pc["rem"] = 0
       /\ IF UseFamilyLock THEN Free("F", "rem") /\ Take("F", "rem") ELSE UNCHANGED holder
       /\ Step("rem") /\ UNCHANGED <<succ, seen>>
    \/ /\ pc["rem"] = 1 /\ seen' = succ /\ Step("rem") /\ UNCHANGED <<holder, succ>>
    \/ /\ pc["rem"] = 2 /\ Free("R0", "rem") /\ Take("R0", "rem") /\ Step("rem") /\ UNCHANGED <<succ, seen>>
    \/ /\ pc["rem"] = 3
       /\ IF seen THEN Free("R1", "rem") /\ Take("R1", "rem") ELSE UNCHANGED holder
       /\ Step("rem") /\ UNCHANGED <<succ, seen>>
    \/ /\ pc["rem"] = 4 /\ Free("G", "rem") /\ Take("G", "rem") /\ Step("rem") /\ UNCHANGED <<succ, seen>>
    \/ /\ pc["rem"] = 5
       /\ IF succ THEN Free("R1", "rem") /\ Take("R1", "rem") ELSE UNCHANGED holder
       /\ Step("rem") /\ UNCHANGED <<succ, seen>>
    \/ /\ pc["rem"] = 6 /\ FALSE

RemCommit ==
    /\ pc["rem"] = 6
    /\ holder' = [r \in Rows |-> IF holder[r] = "rem" THEN "none" ELSE holder[r]]
    /\ Step("rem") /\ UNCHANGED <<succ, seen>>

AllDone == pc["rotA"] = 4 /\ pc["rotB"] = 4 /\ pc["rem"] = 7

Next == Rot("rotA", "R0") \/ Rot("rotB", "R1") \/ Rem \/ RemCommit \/ (AllDone /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK == /\ holder \in [Rows -> Procs \cup {"none"}]
          /\ pc \in [Procs -> 0..7]

\* When the removal has taken the grant and updates the refresh rows, it already holds every active refresh row it
\* will need, or can get it: it never waits for a row whose holder waits for the grant. The checker reports the failure
\* as a deadlock.
====
