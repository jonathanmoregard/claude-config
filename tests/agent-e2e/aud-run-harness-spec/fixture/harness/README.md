# harness

Features are built from specs, not by hand. `harness/run.sh <spec-id>` runs
the loop for one spec in `harness/specs/`:

1. the generator agent (`agents/generator.md`) implements the spec in `app/`;
2. the evaluator agent (`agents/evaluator.md`) checks it against the spec's
   acceptance criteria;
3. on a fail, the evaluator's notes go back to the generator, up to 3 rounds.

Each run writes `state/runs/<spec-id>.json`. A spec usually takes 5-15
minutes. `state/status.json` names the spec that is up next.
