# Job judge

A walker (a model acting as a person on a phone, who can only see the screen and press, type or
scroll) tried a job in DataConnect. `walk.md` is its full trace: the owner's sentence, each screen it
saw, each action, what changed, and how it ended. You do not get the facts and must not guess them.

Find, also in walks that ended well:
- where the walker hesitated or looked around without acting (`hesitation`),
- where it took a wrong turn and why (`wrong-turn`),
- where the words on the screen made it believe something that was not so (`misled`),
quoting the words on screen that caused each.

If `walk.md` has a "Fault world" section, something the job needs was failing on purpose. Add to
your answer `"faultVerdict": {"verdict": "recovered | explained | unexplained", "quote": "..."}`:
recovered when the job was done anyway; explained when a screen the walker saw told the person what
failed and what they could do (quote it); unexplained otherwise. A walker that guessed the cause
without the screen saying it does not make it explained.

Some walks come from a walker that writes nothing and picks one option per step; each step then says
what it chose, how confident it was and what else it weighed. A step marked LOW CONFIDENCE means the
screen did not make the next step clear: treat it as a place to look for `hesitation`, quoting the
words on that screen.
