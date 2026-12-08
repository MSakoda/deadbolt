# Summary parity fixtures

Shared test cases for the end-of-game summary. Each `*.json` file is:

- `name`: the case, same as the file name
- `requirement`: the one sentence the case protects
- `input`: a `SummaryInput` (game status, round, survivors in turn order, the event log)
- `expected`: what the TypeScript `summarize` gives for `input`, as JSON

Read by `packages/engine/test/summary-parity.test.ts` (TypeScript) and by the Java service's parity test.
Both must pass: that is what "the two implementations agree" means.

Do not edit these by hand. Change the edge cases in `packages/engine/src/cli/summary-fixtures.ts` and run:

```
npm run fixtures:summary -w @deadbolt/engine
```
