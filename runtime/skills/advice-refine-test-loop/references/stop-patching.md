# Stop patching

Findings that share one cause go to `one-root-cause.md` first: its one
change at the cause is the replacement, not a patch. A cap-round finding
comes here even then.

A reproduced finding that breaks something written down is not fixed in the
loop when any of these holds:

1. it comes in the cap round (round 3; the CodeRabbit loop's is round 4);
2. it hits the component a finding hit in the round before, and that
   finding's fix changed it. A component is a function, class or mechanism
   (a deadline loop, a parser, a guard), not the file it sits in;
3. it sits in code an earlier round's fix wrote.

Patch nothing for it, then:

1. Group the reproduced findings, every round's, by component. Name the one
   that kept producing them. A lone finding in code an earlier round's fix
   wrote (case 3 above) has no such component: its target is that code, and
   the replacement deletes it.
2. Run the `preferring-mature-packages` ladder on that component.
3. Write the proposal: the library, SDK or platform feature that replaces the
   component, and the code the replacement deletes. Never another guard,
   check or special case. When the ladder finds no replacement: what was
   searched, why each candidate failed, and the simpler design.
4. Ask one closed question: replace <component> with <replacement>
   (recommended), ship with the findings open, or one more round.
   Unattended: write the question to `<notes>/pending_for_human.md` and stop
   with "not converged; redesign proposed".

The ledger rows keep their outcome with `fixed` `open`; the runs row's `stop`
is `redesign`.
