# AGENTS.md

Guidance for coding agents working in this repository. `README.md` is for users. The record of why the tool is built the way it is lives under `docs/`; read `docs/design.md`, `docs/limits.md` and `docs/decisions.md` before changing behaviour.

## What this is

vitant is a mutation testing tool for projects that use Vitest, run as a standalone CLI. Built for Vitest alone, it is to be faster than StrykerJS and at least as accurate: for every mutant it says what the project's own test suite would say if the mutant were in the source for real. The default is for bringing it into a project as it is, fast enough to run all the time, within measured bounds on how often a verdict differs from the suite's; `--strict` is for holding a project to the plain suite's word on every verdict, as a new project can be held to TypeScript's `strict` from the start.

## Priorities

1. **Verdicts are correct within stated bounds by default, and exact under `--strict`.** A verdict says what the plain suite does with the mutant written into the source. By default a detection rests on two failures of the same test, one of them in a run of its whole file that may go beside other test files' runs (Killed, Timeout), or on a test that failed with the mutant with its file to itself and again in a copy of a worker that had tried nothing (Led). Survived rests on every test file the mutant can change passing with it; a mutant that passed the test file nearest to it, where others reach it, is Unconfirmed and counts as survived in the score. The bounds, against ground truth on the benchmark scopes: wrong detections at most 1 in 10,000 detections and 2 a scope; wrong survivors, Unconfirmed included, at most 1.5% of the mutants reported undetected; of a scope's mutants reported Survived, at most 3% wrong where it has 100 or more, else 3. Measured on the four-core Linux runners over 54 scopes, in bench run 49736098046 of `--fast` at eb76655, which this default is, the 93 mutants whose stored entry has a note left aside: no wrong detection among 23,961; 71 wrong survivors of 14,221 (0.50%), every one Unconfirmed; no mutant reported Survived that the suite detects. A bench run of every target fails where its default's reports go over these bounds (`bench/budget.ts`, the budget job of `bench.yml`). The Unconfirmed mutants the suite detects are published per scope in [docs/benchmark.md](docs/benchmark.md#unconfirmed-mutants-the-suite-detects). `--strict` takes no lead, confirms every failure no lead vouches for with a run of the whole file alone on the machine, runs a surviving mutant against every test file that reaches it, and must agree with the suite on every mutant it judges. Nothing may move a verdict outside these bounds: no other change is worth a verdict that may be wrong. Where the default is known to differ from the suite, the class is named in the known differences in [docs/limits.md](docs/limits.md#known-differences), with what removing it would cost, and the fixtures' truth checks let the default get wrong only the mutants listed for it. An option may leave work out for time, as `--confirm` does, only if it concludes nothing from the runs it did not make and reports every mutant it left open under a status of its own; where it stops must not depend on how long anything took.
2. **Then speed: faster than StrykerJS on every benchmark target, in the default mode.**
3. **No tuning to the benchmark.** A rule that only helps the projects under `bench/` is not an improvement.

When a shortcut looks safe, assume it is not until it has been checked against ground truth. Every shortcut that was trusted without that check turned out wrong on some real project; [Deciding](docs/design.md#deciding) lists them.

## Language

Everything in the repository is in English: code, comments, identifiers, error messages, CLI output, tests, documentation, commit messages and pull request text. This holds whatever language the conversation is in.

## Commands

Node 24 runs the TypeScript sources directly; only the package that would be published is built, to JavaScript in `dist/`.

```sh
pnpm install
pnpm build:native    # the addon that copies a worker process; needs Rust 1.85+
pnpm check:quick     # typecheck and unit tests for the editing loop
pnpm test:smoke      # native supervision and small CLI fixtures
pnpm test:e2e test/e2e/cache.test.ts  # one independent e2e group; no separating --
pnpm test            # all unit, smoke and e2e tests
pnpm test:truth      # full basic (--strict, --strict --static and default reports), stuck, clash, walk, unforkable and nest truth checks
pnpm test:packed     # the tool packed (pnpm build first, by itself), installed and run, against a run from the sources
pnpm typecheck

node src/cli.ts --root <project> --mutate 'src/**/*.ts' --report report.json
```

Benchmarks clone third-party projects into `bench/.work/` and take minutes to hours:

```sh
node bench/setup.ts <target>
node bench/tier.ts                    # six short scopes in about five minutes: what each run spent, and whether every verdict held
node bench/tier.ts apps               # a file or two each of three applications, in about four minutes
node bench/run.ts <target> <scope> [--tool stryker,vitant,vitant-strict,vitant-no-clone]   # also checks against bench/truth/; vitant runs with no options, vitant-strict with --strict
node bench/budget.ts <dir>             # the default's reports of a bench run, its artifacts in <dir>, against the bounds of priority 1
node bench/prs.ts <target> [--count N] [--tool vitant,vitant-strict] [--truth]   # the last commits that change a scope, each run over its own diff as a pull request would be
node bench/truth.ts make --target <target> --report <report.json> --out <truth.json> [--related]   # the target's config, variables and Vitest arguments; --root <project> for any other project
gh workflow run truth.yml -f target=<target> -f scope=<scope> [-f shards=8]   # the same on CI, its mutants dealt over jobs and merged into one file (docs/development.md)
node bench/conformance.ts bench/.work/test262   # instrumented code against test262
node bench/flaky.ts <target> <scope> <runs> [--only <pattern>] [--mutant <file:line:column:mutator>]... <file>...   # how often test files fail with no mutant, and with each mutant written in, alone and beside busy loops; the bench workflow's flaky inputs run it on the hosted runners
gh workflow run compare.yml --ref <branch> [-f pair=strict]   # on CI: the branch against where it leaves main, over the scopes in bench/moves.ts, in about half an hour
```

## Layout

| Path | Contents |
|---|---|
| `src/cli.ts` | Argument parsing and the report printed at the end |
| `src/run.ts` | Main process: starts Vitest, plans rounds, aggregates results |
| `src/runtime/runner.ts` | Runs inside Vitest's workers; must not import `vitest` |
| `src/mutate/` | Mutators, placement of the runtime switches, probes |
| `src/session.ts` | What the main process and the workers exchange, through files |
| `src/cache.ts` | What a run stores for `--incremental` and when it still holds |
| `src/platform.ts` | Which build of the addon fits the running platform |
| `native/` | The addon in Rust (`fork()`, supervision of copies) and its build script |
| `npm/` | One package per platform for the built addon |
| `fixtures/basic/` | A small project whose tests each pin down one way a verdict can go wrong |
| `test/` | Tests of the instrumenter and the end-to-end run |
| `bench/` | Benchmark targets, runner, comparison with StrykerJS and between two commits, replays of pull requests, test262 conformance |
| `docs/` | The record: `design.md` (how a verdict is reached and what each rule cost), `benchmark.md` (targets, times, how the verdicts are checked), `decisions.md` (ideas measured and dropped), `limits.md` (what cannot be judged) |

## Verifying a change

- On this machine, run `pnpm typecheck`, `pnpm check:quick` and the e2e files that exercise the change (`pnpm test:e2e test/e2e/<file>`; [Local checks](docs/development.md#local-checks) names the main groups). The complete check is the pull request's standard CI run, green at its head: read it with `gh pr checks` after the last push. It runs every file `pnpm test` runs on macOS arm64 and Linux x64, the packed check on both, and the truth checks on Linux. Until that run is green at the head, the complete check has not been made: report it as pending, not as passed.
- Where no standard run will exist, the complete check is `pnpm test` here: a change that does not go through a pull request. A pull request that selects the docs profile ([CI profiles](docs/development.md#ci-profiles)) runs no tests; such a change that alters a command it documents runs that command here.
- What a local `pnpm test` showed that the standard run does not, failures that came from the machine it ran on rather than the change, is counted in [What a local full run adds](docs/development.md#what-a-local-full-run-adds). Preserve the original test inventory and assertions when reorganizing tests.
- Do not run `test`, `test:truth` or `test:packed` together in one checkout, or two vitant runs on one project root. Truth changes tracked files, and each vitant run replaces its root's session. CI parallelizes these operations only in separate jobs and checkouts. Do not edit tracked files while a test or benchmark uses them.
- For anything that touches instrumentation, planning, the runner or the addon, also run the compare workflow (`gh workflow run compare.yml --ref <branch>`): it runs the branch and the commit it starts from over a fixed set of scopes, with no options by default and with `--strict` for `-f pair=strict` (run both for a change to what `--strict` alone does), lists every mutant whose verdict moved, and fails on one that moved between detected and undetected, Led counting as detected, or on a report that disagrees with `bench/truth/`. A move of a mutant whose `bench/truth/` entry has a note is listed apart and passes: read that group before taking a green run as clean. What the set cannot show, and when the full benchmark is still needed, is in [Comparing two commits](docs/development.md#comparing-two-commits). A changed verdict is a defect until explained; Killed and Timeout swapping for a mutant that both fails a test and loops is the one known benign difference, and by default Killed and Led swapping, which both count as detected. `bench/run.ts` prints every mutant that is not as the last run of the scope on this machine had it. That holds between two runs of unchanged code as well: one of the two is wrong, so write the mutant into the source and run the suite before anything else.
- Judge a change to how much work is done by the counts first: `bench/tier.ts` prints whole-file runs, trials and the time added up over the processes, which a busy machine changes by a few in a hundred between identical runs. Seconds come second and need a quiet machine: they vary by about a tenth between identical runs there, so one run does not show a small gain. The times in `docs/benchmark.md` are taken on CI runners; the table under Benchmark in `README.md` is a copy of its "On hosted CI runners" table and changes with it.
- A trap that produced a wrong verdict gets a minimal reproduction in `fixtures/basic/`. `pnpm test:truth` runs each fixture with `--strict` and with no options against one truth: the run with `--strict` must agree on every mutant it judges, and the default may get wrong only the mutants `fixtures/basic/known-differences.json` lists; it finds what nobody thought to assert. A reproduction whose mutants each keep a run of their file waiting for the watchdog, as `fixtures/nest` does, gets a fixture and a truth lane (`bench/ci.ts`) of its own instead: every full run of the basic fixture would wait for it, a dozen in the e2e files on each platform and two in each truth partition.
- A change to values the target's code observes through Date, performance, fs or process also needs truth comparisons on the full application scopes (umami lib, formbricks utils, actual server, immich utils and services). Small tier scopes missed a fractional Date.now result that broke an application using BigInt; passing them alone is insufficient.
- Ground truth is the suite itself: `bench/truth.ts` writes each mutant into the source and runs Vitest. `bench/truth/` holds what that gave for the benchmark scopes, and `bench/run.ts` fails on a verdict that disagrees, a Led one included; an Unconfirmed one is not judged. An entry is changed only after running the suite by hand, never to match a report.
- Say what was run and what was not. Do not report a platform, a target or a path as working without having run it.
- CI targets about ten minutes for every code PR, including runner/native changes: all seven build/smoke environments, complete Linux/macOS unit/e2e/packed checks, Windows unit tests, and complete Linux truth partitioned by mutant. All seven environments receive complete detail in scheduled/manual full runs; a full run of the exact release commit is required before release. Missing or cancelled required results fail the gate. Benchmarks run manually, apart from a daily check that every target of `bench.yml` still sets up and starts; keep the required before/after benchmark evidence for relevant changes. See [Development workflow](docs/development.md).

## Conventions

- Comments explain why the obvious alternative was rejected or why the natural approach is a trap. No history ("now", "previously", "as requested"), no restating what the code does.
- No compatibility shims or fallback paths unless they are free. An experiment that does not pay off is removed and recorded in `docs/decisions.md` with its numbers.
- The runner works with whichever Vitest the target project resolves (3.0 or later). Do not add a dependency on a Vitest version or internal to `src/runtime/`.
- Pin GitHub Actions to full commit SHAs.
- Do not commit, push or publish unless asked.
