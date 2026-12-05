---- MODULE AccessGrantKey ----
\* The first refresh family of a grant (server/auth.ts, consumeOAuthAuthorizationCodeAtomically) is a new row that a
\* removal's first look cannot see. Postgres READ COMMITTED: a statement that locks rows sees the rows committed when
\* it started. The code exchange inserts R0 (uncommitted) while the removal reads its snapshot without it; then the
\* exchange commits, a rotation B of R0 holds R0 and waits for the grant the removal holds, and the removal's later
\* UPDATE (fresh snapshot) needs R0: a lock cycle. The fix is the grant's advisory key (server/access-keys.ts): the
\* exchange, the rotation and the removal each take it before any row lock and hold it to commit, so no writer of the
\* grant's refresh rows runs while the removal reads, and every writer that comes after sees the removal's result.
EXTENDS Naturals

CONSTANT UseKey   \* TRUE: every writer takes the grant's key first (the code now); FALSE: none does (the code before)

Rows == {"K", "R0", "G"}  \* the grant's advisory key, the first refresh row, the grant row
Procs == {"ex", "rotB", "rem"}

VARIABLES holder,  \* which transaction holds each lock, or "none"
          pc,      \* each transaction's step
          pub,     \* R0 is published (the code exchange committed)
          seen,    \* the removal's snapshot included R0
          gone,    \* the removal committed (the grant is revoked)
          r0End    \* R0 was ended by the removal

vars == <<holder, pc, pub, seen, gone, r0End>>

Free(r, p) == holder[r] \in {"none", p}
Take(r, p) == holder' = [holder EXCEPT ![r] = p]
Step(p) == pc' = [pc EXCEPT ![p] = @ + 1]
Release(p) == holder' = [r \in Rows |-> IF holder[r] = p THEN "none" ELSE holder[r]]

Init == /\ holder = [r \in Rows |-> "none"]
        /\ pc = [p \in Procs |-> 0]
        /\ pub = FALSE
        /\ seen = FALSE
        /\ gone = FALSE
        /\ r0End = FALSE

\* Code exchange: key, look at the grant (a removal that committed first leaves it revoked: no family, abort), insert R0
\* (the new row is locked by its writer), commit (publishes R0).
Ex ==
    \/ /\ pc["ex"] = 0
       /\ IF UseKey THEN Free("K", "ex") /\ Take("K", "ex") ELSE UNCHANGED holder
       /\ Step("ex") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["ex"] = 1 /\ UseKey /\ gone /\ Release("ex") /\ pc' = [pc EXCEPT !["ex"] = 3]
       /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["ex"] = 1 /\ ~(UseKey /\ gone) /\ Free("R0", "ex") /\ Take("R0", "ex") /\ Step("ex")
       /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["ex"] = 2 /\ Release("ex") /\ Step("ex") /\ pub' = TRUE /\ UNCHANGED <<seen, gone, r0End>>

\* Rotation of R0 (starts once R0 is published): key, R0, the grant, commit.
Rot ==
    \/ /\ pc["rotB"] = 0 /\ pc["ex"] = 3 /\ ~pub /\ pc' = [pc EXCEPT !["rotB"] = 4]
       /\ UNCHANGED <<holder, pub, seen, gone, r0End>>   \* R0 was never made: nothing to rotate
    \/ /\ pc["rotB"] = 0 /\ pub
       /\ IF UseKey THEN Free("K", "rotB") /\ Take("K", "rotB") ELSE UNCHANGED holder
       /\ Step("rotB") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rotB"] = 1 /\ Free("R0", "rotB") /\ Take("R0", "rotB") /\ Step("rotB") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rotB"] = 2 /\ Free("G", "rotB") /\ Take("G", "rotB") /\ Step("rotB") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rotB"] = 3 /\ Release("rotB") /\ Step("rotB") /\ UNCHANGED <<pub, seen, gone, r0End>>

\* Removal: key, read the active refresh rows (snapshot), lock R0 if the snapshot had it, lock the grant, then UPDATE
\* the refresh rows with a fresh snapshot (R0 now if it is published), commit.
Rem ==
    \/ /\ pc["rem"] = 0
       /\ IF UseKey THEN Free("K", "rem") /\ Take("K", "rem") ELSE UNCHANGED holder
       /\ Step("rem") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rem"] = 1 /\ seen' = pub /\ Step("rem") /\ UNCHANGED <<holder, pub, gone, r0End>>
    \/ /\ pc["rem"] = 2
       /\ IF seen THEN Free("R0", "rem") /\ Take("R0", "rem") ELSE UNCHANGED holder
       /\ Step("rem") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rem"] = 3 /\ Free("G", "rem") /\ Take("G", "rem") /\ Step("rem") /\ UNCHANGED <<pub, seen, gone, r0End>>
    \/ /\ pc["rem"] = 4
       /\ IF pub THEN Free("R0", "rem") /\ Take("R0", "rem") ELSE UNCHANGED holder
       /\ r0End' = pub
       /\ Step("rem") /\ UNCHANGED <<pub, seen, gone>>
    \/ /\ pc["rem"] = 5 /\ Release("rem") /\ Step("rem") /\ gone' = TRUE /\ UNCHANGED <<pub, seen, r0End>>

AllDone == pc["ex"] = 3 /\ pc["rotB"] = 4 /\ pc["rem"] = 6

Next == Ex \/ Rot \/ Rem \/ (AllDone /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK == /\ holder \in [Rows -> Procs \cup {"none"}]
          /\ pc \in [Procs -> 0..6]

\* When everything has finished, no refresh row is left active behind the removal: R0 either does not exist (the
\* exchange saw the revoked grant) or the removal's UPDATE ended it.
Safe == (pc["rem"] = 6 /\ pc["ex"] = 3) => (pub => r0End)
====
