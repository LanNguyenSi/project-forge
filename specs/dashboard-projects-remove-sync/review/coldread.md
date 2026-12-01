---
digest: sha256:06b037fef25dd9cb0c7dc585ca392d17ec2907e4902fe8f7e0f77e1b9c1400b0
independent: true
---

Read: delta, round 4, previous digest sha256:babb787642b95c01c25d5180220a29df172e3b7a30b45433f89256e91732e6a2

This read was done after the loop ended, to restore a current digest. It is
not a loop round. I read the mechanical diff of spec.md and testplan.yaml
against the round-3 findings. The diff changes AC-11, AC-15, DF-9 and TP-8.
source/ did not change. I re-read AC-2, AC-13, AC-19, DF-5 and TP-4 for
context. I checked that lib/github.ts still exports fetchGitHubUser (line
36), which the new DF-9 text names.

## Status of round-3 findings

- medium (AC-11 calls an uncheckable apply answer "kept / found again",
  but TP-8 expects "not checked"): fixed. AC-11 now says that a 200 answer,
  with the same or another full name, is kept and said to be found again.
  An answer that AC-13 classes as uncheckable (403, 429, 5xx, a DF-8
  timeout or a network error) is now reported as not checked. Both kinds of
  not checked, from such an answer or from the AC-19 budget, are shown
  under the AC-13 label and are never said to be found again. AC-15 makes
  the same split for the relink list. DF-5 already lists "not checked". TP-8
  now adds L (503) and M (429), which must be reported "not checked, not
  kept", and K (aborted at 5 s), which must be reported not checked. These
  expectations now match the normative text.
- low (DF-9 did not cover the token check): fixed. DF-9 now covers the
  token check. It says the sync does not call fetchGitHubUser unchanged but
  sorts the token check the same way: 401, 403 and 404 mean rejected,
  anything else means unreachable. That matches AC-16. affects_behavior
  stays false, which is plausible because what the user sees is set by
  AC-16.
- low (TP-8's J/K case had no "before 60 s" clause): fixed. The hanging
  case now expects the step to answer before 60 s of fake time. An
  implementation without a per-lookup bound no longer passes.
- low (TP-1 checks the fetch call only): acknowledged earlier, no change.
  This remains an accepted residual.

## 1. Builder check

- low: AC-15 says what the apply step reports for a relink entry that is
  kept, but not what the card shows for it. AC-11 gives the "found again"
  wording for a removal entry. For a relink entry the apply reports as
  kept, a builder must choose between showing nothing extra and showing
  some note. This is harmless, but a sentence such as "a kept relink entry
  is shown unchanged" would close the gap.
- no other finding. AC-11 and AC-15 are now consistent with AC-13, AC-19
  and DF-5.

## 2. Refutation attempt per test-plan row (changed rows)

- TP-8, low: TP-8 tests only two of the uncheckable answers on apply: 503
  for L on the removal list and 429 for M on the relink list. An
  implementation that sorts 403 or a network error on apply as kept, or
  that treats 5xx as not checked only on the removal list, would still
  pass. The DF-8 timeout case is covered by K. Adding a 403 entry, or a
  network-error entry, to one of the two lists would close this. This is
  low because AC-13's list is fixed and one shared classification is the
  obvious design.
- TP-4, low (not in the diff, but affected by the change to AC-15): TP-4's
  apply answer has no relink entry reported as not checked. A card that
  shows a not-checked relink entry as kept, or does not show it at all,
  passes TP-4. Adding to TP-4's apply answer a second link change reported
  as not checked, expected under "could not be checked", would close this.
- TP-1, TP-2, TP-3, TP-5, TP-6, TP-7 and TP-9 did not change: no finding.

## 3. Ledger assignment

No finding. The changed ACs keep their sources, SL-16 and SL-17, and no
source line or `out` assignment changed.

## 4. Evidence kind

No finding. The new apply behaviour is proven by the red-first
integration row TP-8, and the card display by the red-first unit row TP-4.

## 5. Triage plausibility

No finding. No triage field changed, and the class `actionable` still
fits.

## 6. Instruction-shaped requirements in source/

No finding. source/ did not change, and the earlier reading stands.

Remaining: no high or medium finding. Lows: AC-15 gives no card wording
for a kept relink entry; TP-8 does not test 403 or a network error on
apply; TP-4 has no relink entry reported as not checked; TP-1 is an
accepted residual.
