# Fixture journal-100

A job journal (`job-journal/1`, see [docs/job-journal.md](../../../docs/job-journal.md)) with invented names: machines `builder`,
`mini` and `main` (the origin), classes `compile`, `heavy-test`, `portable-test`, `gate` and `bash-test`. 100 finished entries
(96 jobs and 4 `group` entries, the gates) and 3 live ones (2 running, 1 waiting). Every entry is one `<id>.json` file as a
writer prints it.

`expected.json` is the table of counts that the counting rules give for it. The page's model test (`test/ui-journal-model.test.mjs`)
asserts it. A scheduler that reports the same split (a history command of its own) can assert the same table against the same
files, so two implementations of the rules cannot drift: change an entry only together with `expected.json`.

The rules the table follows:

- The window is the newest 100 finished entries plus the live ones. Only leaf entries count; a `group` entry is a gate.
- A finished leaf ran on the machine of its last attempt. A live leaf is on the machine of its running attempt (`outcome` `running` and no end time, absent or `null`; none
  between two attempts). A finished one with no machine ran nowhere (three entries here: the infrastructure dropped them and no machine was
  left): `window.nowhere` counts them (`jobs`, and `infra` of those), and each class has its own `nowhere`. A live one with no
  machine is `waiting`. `finished + live = groups + waiting + nowhere.jobs + the jobs of the machines`.
- Busy time sums the attempts that have ended, infra attempts included (`infraMs` is their part). A live attempt adds none.
- `fallbacks` counts `placement.kind` `fallback`, `owner` counts `owner` (the user asked for the dispatching machine: `-Local` in the example scheduler). `failures` is
  outcome `failed` or `limit`, `infra` is outcome `infra`.
- By class: `total` is the entries that ran somewhere, `ranThere` those that ran on the class's `preferred` machine, `elsewhere` the
  others by machine, `medianWaitMs` the median of `times.started - times.requested` (two middle values: the mean, rounded down).
