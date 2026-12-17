# vitant

Mutation testing for Vitest. Every verdict is what your own test suite would give; the run is faster than running it once per mutant.

[![native](https://github.com/wadackel/vitant/actions/workflows/native.yml/badge.svg?branch=main)](https://github.com/wadackel/vitant/actions/workflows/native.yml)
[![bench](https://github.com/wadackel/vitant/actions/workflows/bench.yml/badge.svg?branch=main&event=workflow_dispatch)](https://github.com/wadackel/vitant/actions/workflows/bench.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Why vitant

- **Verdicts held to your suite.** A mutant is Killed or Survived on what your test files do when run whole, in a fresh process, with the mutant on from before the file is imported. By default a mutant is also Led where a test failed with it with its file to itself and again in a fresh copy of a worker, and Unconfirmed where it passed the test file nearest to it and others reach it; `--strict` runs the files in both cases, and makes each run that confirms a failure with nothing else on the machine. The verdicts on the benchmark scopes are checked against the suite with the mutant written into the source: every mutant on some scopes, a sample and every survivor on others. On 54 scopes on Linux the default had no wrong Killed, Timeout, Led or Survived; of the mutants it left undetected, 0.5%, all Unconfirmed, are ones the suite detects ([per scope](docs/benchmark.md#unconfirmed-mutants-the-suite-detects)). [Limits](#limits) lists what cannot be judged that way.
- **Faster than a run per mutant.** See [Benchmark](#benchmark) for StrykerJS comparisons on pinned projects and the limits of each comparison.
- **Any Vitest from 3.0.** Run against 3.0, 3.2, 4.1 and 5.0.
- **Nothing to configure.** No plugin, no config change, no code added to your tests. vitant finds the Vitest config and the sources under `src`.

## Why not vitant

- Your tests do not run on Vitest.
- You cannot run Node 24.
- You are on Windows: every run starts a worker of its own there, since copying one needs `fork()`, and with no copy no lead is taken, so every detection waits for a run of its file. One scope has been run on Windows, none timed.
- Your tests rewrite files they share, or remove the temp directory. vitant names such files, or the directory, and ends with exit code 1.
- You rely on type tests. They are not run.
- You rely on StrykerJS directives. `// Stryker disable` is ignored.

## Quick start

> [!NOTE]
> vitant is not on npm yet. Until it is, clone this repository and run it from the sources: see [CONTRIBUTING.md](CONTRIBUTING.md).

```sh
npm install -D vitant
npx vitant --mutate 'src/**/*.ts'
```

The end of a run on the fixture project in this repository looks like this:

```
Killed 142  Timeout 4  Survived 50  NoCoverage 9  Static 5  Pending 0
score 71.22% (covered 74.49%)  51 tests in 26 files, vitest 5.0.3
time 15.1s (generate 0.0s, run 15.0s, rounds 15)
whole-file runs 233: 224 in copies of a worker (43 made before the file loaded, 181 after), 9 in workers started for them
```

## Usage

```sh
# Mutate files matching a glob in another project, and write a report
npx vitant --root ../my-app --mutate 'src/**/*.ts' --report report.json

# Mutate only what changed since a git ref, as a pull request check would
npx vitant --changed origin/main

# Reuse the last run's results for test files that loaded nothing that changed
npx vitant --changed origin/main --incremental

# Write a page that shows the result in mutation-testing-elements
npx vitant --mutate 'src/**/*.ts' --elements report.html
```

Positional arguments are passed to Vitest as test file filters.

### In CI

The score never fails the run: there is no threshold option. The exit code is 1 when a test file had to be given up on and its mutants are left pending, when no test ran at all (unless the last run's coverage showed that none had to), when files under version control are not as they were before the run, or when tests removed the temp directory they were given. Bad arguments exit with 2. For a pull request check, `--changed <ref>` keeps the run to the lines changed since that git ref, compared with the working tree, so pass the merge base rather than a branch that has moved on. `--incremental` reuses the last run's results for test files that loaded nothing that changed; the results live in `node_modules/.vitant/`, which a fresh runner starts without, so keep that directory in the CI cache.

A run can be split across jobs. `--shard <i>/<n>` mutates only the i-th of n shares of the files, dealt so that each has about as many mutants, and every machine deals the same sources the same way. `vitant merge` makes one report of the shares' reports, and refuses a share left out, given twice or with another count:

```sh
npx vitant --shard 1/3 --report shard-1.json   # in each of three jobs, with its own index
npx vitant merge --report vitant.json --elements vitant.html shard-1.json shard-2.json shard-3.json
```

Shares are of whole files, so a file with most of the mutants makes its share the largest: ufo's 918 came out as 433, 248 and 237. Each mutant is judged in its share as in a run of all of them; on the fixture project and on ufo, three shares merged gave every mutant the verdict one run of all of them gave. What takes longer is the start of each job and the round that runs every test file a share's files reach. The test files whose runs fail each other are found in each share by itself.

## Options

| Option | Default | Effect |
|---|---|---|
| `--root <dir>` | the current directory | The project, where its Vitest config is. |
| `--config <file>` | the one Vitest finds in the root, `vitest.config.ts` and the like | The Vitest config file, a path relative to the root, for a suite that runs as `vitest --config <file>`. |
| `--mutate <glob>` | the sources under `src` | Files to mutate. Repeatable. Only JavaScript and TypeScript are mutated: a file of another kind it matches, a `.vue` or `.svelte` component for one, is named in the output and left out. |
| `--exclude <glob>` | | Files not to mutate. Repeatable. |
| `--changed <ref>` | | Only mutants whose code lies entirely on lines changed since the git ref. |
| `--shard <i>/<n>` | | Only the i-th of n shares of the files to mutate, with about as many mutants in each; `vitant merge --report <file> [--elements <file>] <reports>...` makes one report of them. |
| `--project <name>` | every project | The Vitest project to run. Repeatable. |
| `--report <file>` | | Write every mutant with its status as JSON. |
| `--elements <file>` | | Write the result for [mutation-testing-elements](https://github.com/stryker-mutator/mutation-testing-elements): a page for a name ending in `.html`, JSON otherwise. |
| `--incremental` | off | Reuse the last run's results for test files nothing they load has changed in; a change to comments, layout or types alone is no change. With `--changed <ref>` and without `--strict`, over a cache from a run made at the ref, the first round also leaves out the test files whose tests reached no function the diff changes. |
| `--static` | off | Judge mutants reached only while a module loads. |
| `--confirm <n>` | 1 | Let a mutant go once it has passed the `n` test files nearest to it, and report it as Unconfirmed, not Survived, where others reach it. Not with `--strict`, which runs every test file that reaches the mutant. |
| `--strict` | off | Hold every verdict to runs of whole test files. A mutant a test failed with is detected once a run of its file fails, not led by that test failing again in a copy; a failure no lead vouches for is confirmed by a run of the file with nothing else on the machine, not beside other test files' runs, where two files that share a port or a path and never meet in the suite could fail each other; and a mutant survives once every test file that reaches it has passed. |
| `--no-related` | | Run every test file, not only those that import a mutated file. |
| `--no-clone` | | Start a worker for every whole-file run instead of copying one. |
| `--max-workers <n>` | the number of processors | Workers at once. More than that and tests that wait on the clock fail on a machine that is behind; a third more gave wrong verdicts on hosted CI runners. |
| `--recycle-heap-mb <n>` | a third of the machine's memory divided by the workers, between 512 and 1,536 | A worker hands over once its live heap passes this, or its resident size passes 1.5 times this; where one of the two was already past it as the worker began to try, once either grows past both its limit and what it held then by a quarter of that, or by the worker's share of the memory the machine has to spare if that is less. Lower uses less memory and costs more restarts. |
| `--memory-mb <n>` | what the machine has available, less a sixteenth of its memory | The most the processes that run test files may be expected to hold together. From the second round on, a process waits for room before it starts on a file, going by what the file's processes were seen to hold; it is a forecast, not a hard limit, and a process goes anyway where nothing else could give memory back, so none is left out. Where workers are not copied (`--no-clone`, Windows) nothing waits. |
| `--timeout-factor <n>` | 4 | A test may take this many times what it took unmutated. |
| `--timeout-ms <n>` | 3000 | And this much on top, in milliseconds. |
| `--help` | | Print the usage. |
| `--version` | | Print the version. |

The default trades part of the answer for time, and `--strict` gives it back. A led mutant counts as detected in the score: on the Linux benchmark runs no led mutant was one the suite passes with, and locally two of about 21,000 were. An Unconfirmed one counts as survived: of those, 71 of 5,234 on 54 Linux scopes were ones the suite detects. On 16 scopes on the Linux runners the default was 1.14 to 4.95 times as fast as the tool without leads and the `--confirm` limit, which is `--strict` but for its runs alone on the machine; what each part saves and what it leaves out is measured in [docs/design.md](docs/design.md#tuning).

## Statuses

| Status | Meaning |
|---|---|
| Killed | A test file failed when run whole, in a fresh worker, with the mutant on from before the file was imported: in a test that had failed with the mutant while trying it, or in the same test in a second such run. |
| Timeout | The same, with the file running into a loop or a hang instead of failing. Counted as detected. |
| Survived | Every test file the mutant can change anything in passed, run that way. |
| Unconfirmed | No run settled the mutant: a test that reaches it was left out for failing with no mutant on (one that never passed, every mutant in the sources its file loads), failed in one run of its file and passed in another, or has failed and passed with another mutant; or three runs of a file failed in a different test each time; or it passed the test files nearest to it, as many as `--confirm` says, one by default, and the others that reach it were not run. Counted as survived in the score. |
| Led | A test failed with the mutant while trying it with its file to itself, passed again without it, and failed again with the mutant in a fresh copy of a worker that had tried nothing; no run of the whole file was made. Counted as detected in the score. Never with `--strict`, nor where workers are not copied (`--no-clone`, Windows). |
| NoCoverage | No test runs the mutated code. |
| Static | Reached only while loading and left unjudged. `--static` requests verdicts for these mutants. |
| Pending | The run gave up on a test file before the mutant was settled. The report's `abandonedFiles` says why for each file: it failed with no mutant on and nothing else running, with no test to name (`restless`); it still had runs to make after `--max-rounds` rounds (`round cap`); or after three rounds in a row that added nothing to what the runs had found (`no headway`), with what those rounds gave it to do and how each run ended. |

The exact definitions are in [docs/design.md](docs/design.md#statuses).

## How it works

- **Mutants are compiled in once, behind runtime switches.** Every mutant of a file goes into the source at the same time, as `__vitant__.q[7] === 1 ? a - b : a + b`, one switch for each site. The mutators and their names follow StrykerJS.
- **Mutants are tried inside the workers that are already running.** A custom runner repeats each test with one mutant on per repeat, so the test file is imported once for hundreds of mutants. A failure is checked against a run without the mutant.
- **Runs that cannot change anything are skipped.** During a test's unmutated run, probes compute what each mutated expression would have produced and follow the value as far as nothing else could see it. A test that cannot fail because of a mutant is not run with it.
- **Verdicts come from whole-file runs.** What a test does with a mutant inside a shared worker is a lead, not a verdict. Each mutant is settled by running test files whole, in a fresh worker, with the mutant on from the start; by default a lead stands where its test fails again with its file to itself in a fresh copy of a worker, and the mutant is reported as Led.
- **A fresh worker is a copy, not a start.** A worker that has loaded Vitest and the environment copies itself with `fork()` for each whole-file run, through a small addon in Rust. Where there is no `fork()`, a worker is started instead.
- **Results carry over on request.** With `--incremental`, a test file's results are reused when nothing it loaded has changed.

How each step was arrived at, what it costs, and what went wrong before it existed: [docs/design.md](docs/design.md).

## Benchmark

StrykerJS 10.1.1 and vitant at [7370ec0](https://github.com/wadackel/vitant/commit/7370ec02ed52d1d40af718759d1a570fcaca018d), one after the other in each job, one run each, on 17 December 2026 on four-core Ubuntu 24.04 runners ([run](https://github.com/wadackel/vitant/actions/runs/49940342486)); vitant `--strict` in jobs of its own the same day ([run](https://github.com/wadackel/vitant/actions/runs/49940346689)). Every Linux report left no mutant pending and none had a verdict the suite disagrees with but as stored notes say. For the default, "agree" counts a Led mutant the suite fails with, and "not judged" counts mutants reported as Static or Unconfirmed: the suite detects 82 of the 14,232 the default reported undetected, all of them Unconfirmed ([per scope](docs/benchmark.md#unconfirmed-mutants-the-suite-detects)). The macOS columns are of vitant at [b8398d2](https://github.com/wadackel/vitant/commit/b8398d251aa2bfcf099673c67e9a95e2682b953b), from 1 to 2 December 2026 on three-core macOS 15 runners, an Apple M1 ([run](https://github.com/wadackel/vitant/actions/runs/46552357476)), whose default was what `--strict` is now but for its runs alone on the machine; they are to be made again with the default. There every report agreed with every stored ground-truth entry it judged; on headlamp `api` on macOS vitant did not finish within a job's six hours and left no report; run again in four shares of its files, a job each, to check its verdicts ([run](https://github.com/wadackel/vitant/actions/runs/46815792161)), it left no mutant pending and agreed with every entry it judged, and the shares' times are not a benchmark time. Only times from one job compare, and the processor of each Linux job is named. Why StrykerJS does not start where it does not, and what is known of why vitant is the slower where it is: [docs/benchmark.md](docs/benchmark.md#every-target-at-7370ec0); which macOS rows ran in jobs of their own: [the run at b8398d2](docs/benchmark.md#every-target-at-b8398d2).

| Target and scope | Linux processor | StrykerJS | vitant | Against the suite | `--strict` processor | vitant `--strict` | Against the suite | macOS at b8398d2, the old default: StrykerJS | vitant | Against the suite |
|---|---|---|---|---|---|---|---|---|---|---|
| ufo `all` | Xeon 6975P-C | 63 s | 10 s | 738 agree, 9 not judged | EPYC 9V45 | 31 s | all 747 agree | 54 s | 45 s | all 747 agree |
| zustand `all` | Xeon 6975P-C | 170 s | 33 s | 493 agree, 18 not judged | EPYC 7763 | 78 s | all 511 agree | 287 s | 78 s | all 511 agree |
| es-toolkit `array` | EPYC 9V74 | 288 s | 63 s | 663 agree, 25 not judged | Xeon 6975P-C | 151 s | all 688 agree | 420 s | 278 s | all 688 agree |
| es-toolkit `pr` | EPYC 9V45 | 23 s | 13 s | 91 agree, 2 not judged | Xeon 6975P-C | 42 s | all 93 agree | 37 s | 47 s | all 93 agree |
| immer `all` | EPYC 7763 | 1,129 s | 316 s | 1,186 agree, 101 not judged | EPYC 7763 | 535 s | all 1,287 agree | 979 s | 450 s | all 1,287 agree |
| pinia `pinia` | EPYC 9V74 | does not start | 39 s | 485 agree, 56 not judged | EPYC 9V74 | 60 s | all 541 agree | does not start | 116 s | all 541 agree |
| jotai `vanilla` | EPYC 9V45 | 1,203 s | 133 s | 931 agree, 95 not judged | Xeon PLATINUM 8573C | 331 s | all 1,026 agree | 1,918 s | 479 s | all 1,026 agree |
| query `core` | EPYC 9V45 | 1,199 s | 97 s | 288 agree, 202 not judged | EPYC 7763 | 267 s | all 490 agree | 1,729 s | 465 s | all 489 agree |
| hono `router` | Xeon PLATINUM 8573C | 494 s | 104 s | 718 agree, 21 not judged | Xeon 6975P-C | 193 s | all 739 agree | 494 s | 281 s | all 739 agree |
| hono `utils` | EPYC 9V74 | 494 s | 178 s | 213 agree, 1 as their notes say, 140 not judged | Xeon 6975P-C | 389 s | 353 agree, 1 as their notes say | 708 s | 492 s | 353 agree, 1 as their notes say |
| excalidraw `pr` | EPYC 9V74 | 790 s | 517 s | 50 agree, 4 not judged | EPYC 9V45 | 688 s | all 54 agree | 925 s | 1,684 s | all 54 agree |
| vue `reactivity` | EPYC 7763 | does not start | 604 s | 1,393 agree, 202 not judged | Xeon PLATINUM 8573C | 543 s | 1,400 agree, 195 not judged | does not start | 576 s | 1,400 agree, 195 not judged |
| vue `pr` | EPYC 9V74 | does not start | 32 s | no stored entries | Xeon 6975P-C | 29 s | no stored entries | does not start | 54 s | no stored entries |
| solid `reactive` | EPYC 7763 | does not start | 942 s | 1,211 agree, 243 not judged | EPYC 9V74 | 660 s | 1,450 agree, 4 not judged | does not start | 1,142 s | 1,450 agree, 4 not judged |
| pacer `timing` | Xeon PLATINUM 8573C | 128 s | 20 s | 527 agree, 29 not judged | EPYC 9V45 | 36 s | 551 agree, 5 not judged | 138 s | 55 s | 551 agree, 5 not judged |
| xstate `core` | EPYC 9V74 | 596 s | 161 s | 976 agree, 115 not judged | Xeon 6975P-C | 344 s | 1,090 agree, 1 not judged | 884 s | 604 s | 1,090 agree, 1 not judged |
| valibot `schemas` | Xeon 6975P-C | 759 s | 87 s | 3,075 agree, 33 not judged | Xeon 6973P-C | 138 s | all 3,108 agree | 809 s | 234 s | all 3,108 agree |
| shiki `transformers` | Xeon 6975P-C | does not start | 104 s | 785 agree, 102 not judged | EPYC 9V45 | 261 s | 884 agree, 3 not judged | does not start | 397 s | 884 agree, 3 not judged |
| effect `data` | Xeon 6975P-C | does not start | 664 s | 153 agree, 62 not judged | Xeon 6975P-C | 3,175 s | 201 agree, 14 not judged | does not start | 2,679 s | 65 agree, 146 not judged |
| h3 `utils` | Xeon 6975P-C | does not start | 402 s | 589 agree, 63 as their notes say, 223 not judged | EPYC 7763 | 1,197 s | 782 agree, 90 as their notes say, 3 not judged | does not start | 1,245 s | 783 agree, 90 as their notes say, 2 not judged |
| i18next `translation` | EPYC 9V45 | 152 s | 55 s | 279 agree, 42 not judged | Xeon PLATINUM 8573C | 97 s | 317 agree, 4 not judged | 205 s | 105 s | 317 agree, 4 not judged |
| yaml `lexer` | EPYC 9V74 | 722 s | 116 s | 379 agree, 62 not judged | EPYC 9V74 | 468 s | 438 agree, 3 not judged | 903 s | 598 s | 438 agree, 3 not judged |
| date-fns `dates` | EPYC 9V45 | 58 s, not comparable | 19 s | 215 agree, 22 not judged | EPYC 9V74 | 23 s | 235 agree, 2 not judged | 53 s, not comparable | 17 s | 235 agree, 2 not judged |
| Secretlint `messages` | Xeon PLATINUM 8573C | 11 s | 4 s | all 99 agree | EPYC 7763 | 4 s | all 99 agree | 11 s | 5 s | all 99 agree |
| CSpell `distance` | EPYC 9V74 | 114 s | 38 s | 234 agree, 18 not judged | EPYC 9V74 | 68 s | 248 agree, 4 not judged | 96 s | 76 s | 248 agree, 4 not judged |
| commitlint `lint` | Xeon 6975P-C | 23 s | 4 s | all 198 agree | EPYC 9V74 | 6 s | all 198 agree | 39 s | 9 s | all 198 agree |
| umami `lib` | EPYC 7763 | 3,052 s | 725 s | 1,127 agree, 251 not judged | Xeon 6973P-C | 990 s | all 1,378 agree | 2,472 s | 1,384 s | all 1,378 agree |
| formbricks `utils` | Xeon 6975P-C | 1,491 s | 718 s | 414 agree, 104 not judged | EPYC 9V74 | 1,086 s | all 518 agree | 2,338 s | 4,339 s | 516 agree, 2 not judged |
| actual `server` | Xeon PLATINUM 8573C | 13,395 s | 4,577 s | 204 agree, 72 not judged | Xeon 6975P-C | 7,132 s | all 276 agree | 8,935 s | 5,701 s | all 276 agree |
| immich `utils` | EPYC 9V74 | 2,968 s | 1,002 s | 459 agree, 126 not judged | EPYC 7763 | 2,283 s | all 585 agree | 4,818 s | 6,295 s | all 585 agree |
| immich `services` | EPYC 9V74 | 7,263 s | 2,060 s | 282 agree, 1 not judged | Xeon PLATINUM 8573C | 2,452 s | all 283 agree | 7,989 s | 12,034 s | all 283 agree |
| Roo-Code `utils` | EPYC 9V45 | does not start | 322 s | 167 agree, 38 not judged | EPYC 7763 | 1,418 s | all 205 agree | does not start | 2,791 s | all 205 agree |
| koel `composables` | EPYC 7763 | does not start | 1,822 s | 815 agree, 305 not judged | EPYC 9V74 | 1,826 s | all 1,120 agree | does not start | 1,875 s | all 1,120 agree |
| homepage `utils` | EPYC 9V45 | 498 s | 210 s | 681 agree, 45 not judged | Xeon PLATINUM 8573C | 875 s | all 726 agree | 672 s | 1,155 s | all 726 agree |
| tailwindcss `parsers` | Xeon 6975P-C | 1,614 s | 490 s | 797 agree, 46 not judged | Xeon 6975P-C | 1,790 s | all 843 agree | 3,352 s | 5,914 s | 830 agree, 13 not judged |
| sentry `utils` | Xeon PLATINUM 8573C | 558 s | 288 s | 750 agree, 135 not judged | Xeon 6975P-C | 420 s | all 885 agree | 586 s | 610 s | all 885 agree |
| lobehub `topic` | Xeon PLATINUM 8573C | 2,820 s | 1,306 s | 406 agree, 96 not judged | EPYC 9V45 | 1,315 s | all 502 agree | 2,849 s | 4,225 s | all 502 agree |
| Shopify CLI `node` | Xeon 6975P-C | does not start | 159 s | 668 agree, 7 not judged | Xeon 6975P-C | 173 s | all 675 agree | does not start | 898 s | all 675 agree |
| promptfoo `assertions` | Xeon 6975P-C | does not start | 239 s | 454 agree, 28 not judged | Xeon PLATINUM 8573C | 524 s | all 482 agree | does not start | 1,118 s | all 481 agree |
| ComfyUI_frontend `stores` | EPYC 9V45 | 1,336 s | 1,249 s | 999 agree, 42 not judged | Xeon 6975P-C | 2,448 s | all 1,041 agree | 3,074 s | 3,557 s | all 1,041 agree |
| freelens `utils` | EPYC 7763 | not run (`strykerSkip`) | 7,072 s | 357 agree, 53 not judged | Xeon 6975P-C | 3,969 s | all 410 agree | not run (`strykerSkip`) | 12,533 s | all 410 agree |
| n8n `proxy` | EPYC 9V45 | 952 s | 453 s | 1,247 agree, 104 not judged | EPYC 7763 | 1,238 s | 1,350 agree, 1 as their notes say | 1,302 s | 1,065 s | 1,350 agree, 1 as their notes say |
| headlamp `api` | EPYC 7763 | 2,930 s | 3,521 s | 574 agree, 67 not judged | EPYC 9V45 | 5,598 s | 640 agree, 1 not judged | 4,461 s | not finished, ended at 19,923 s | 640 agree, 1 not judged, in four shards |
| zod `core` | EPYC 9V74 | does not start | 447 s | 760 agree, 480 not judged | EPYC 9V74 | 2,026 s | all 1,240 agree | does not start | 2,703 s | all 1,240 agree |
| vercel/ai `node` | EPYC 7763 | 2,202 s | 453 s | 527 agree, 229 not judged | EPYC 9V74 | 792 s | all 756 agree | 1,966 s | 986 s | all 756 agree |
| vercel/ai `edge` | Xeon PLATINUM 8573C | 2,153 s | 529 s | 528 agree, 229 not judged | EPYC 7763 | 987 s | all 757 agree | 1,777 s | 922 s | all 757 agree |
| SvelteKit `server` | Xeon 6973P-C | not run (`strykerSkip`) | 344 s | 992 agree, 17 as their notes say, 52 not judged | EPYC 7763 | 340 s | 1,044 agree, 17 as their notes say | not run (`strykerSkip`) | 608 s | 1,044 agree, 17 as their notes say |
| renovate `util` | Xeon 6975P-C | does not start | 343 s | 434 agree, 37 not judged | Xeon 6973P-C | 471 s | 459 agree, 12 not judged | does not start | 874 s | 470 agree, 1 as their notes say |
| lint-staged `lib` | EPYC 7763 | 5,981 s, not comparable | 2,140 s | 329 agree, 202 not judged | EPYC 9V74 | 3,414 s | all 531 agree | 7,959 s, not comparable | 7,219 s | all 530 agree |
| happy-dom `selectors` | EPYC 7763 | does not start | 404 s | 588 agree, 114 not judged | Xeon 6975P-C | 652 s | all 702 agree | does not start | 443 s | all 702 agree |
| mikro-orm `core` | Xeon 6973P-C | 1,873 s | 2,040 s | 492 agree, 124 not judged | EPYC 7763 | 2,882 s | all 616 agree | 2,656 s | 2,656 s | all 616 agree |
| coder `agents` | EPYC 7763 | does not start | 393 s | 2,612 agree, 58 not judged | EPYC 9V45 | 455 s | all 2,670 agree | does not start | 924 s | all 2,670 agree |
| element-plus `table` | EPYC 9V74 | 3,846 s | 4,035 s | 1,848 agree, 240 not judged | Xeon PLATINUM 8573C | 5,004 s | all 2,088 agree | 3,296 s | 5,292 s | all 2,088 agree |
| element-plus `hooks` | EPYC 7763 | 343 s, not comparable | 2,528 s | 853 agree, 201 not judged | Xeon PLATINUM 8573C | 5,492 s | all 1,054 agree | 307 s, not comparable | 6,284 s | 1,050 agree, 4 not judged |
| fast-check `check` | EPYC 9V74 | does not start | 3,021 s | 445 agree, 88 not judged | Xeon PLATINUM 8573C | 7,208 s | all 533 agree | does not start | 9,183 s | all 519 agree |

On Linux vitant is the slower on headlamp `api`, mikro-orm `core` and element-plus `table`. On macOS, at b8398d2, it is the slower on es-toolkit `pr`, excalidraw `pr`, homepage `utils`, tailwindcss `parsers`, lobehub `topic`, ComfyUI_frontend `stores`, headlamp `api` and element-plus `table`, the two took the same time on mikro-orm `core`, and it is also the slower on immich `utils` and `services`, formbricks `utils` and sentry `utils`.

## Limits

- **Type tests are not run.** A mutant that only breaks types passes here.
- **Tests that read the source from disk see the original.** Mutants live in what Vitest serves, not in the files.
- **One test file runs in many processes at once**, which a plain run never does. Tests that listen on a port or write files next to themselves get in each other's way; vitant notices and runs such a file one process at a time.
- **A Vitest project with a config file of its own is not run.** Projects written inline in the root config, under `test.projects` or, before Vitest 4, `test.workspace`, are.
- **Only JavaScript and TypeScript are mutated.** The `<script>` of a `.vue` or `.svelte` component is not: such a file is named in the output and left out.
- **A file the project's own plugins compile otherwise once instrumented is left out** and named, with why: one whose source and instrumented code import different modules after the plugins, as a hook the React Compiler compiles from its source and gives up on instrumented. A plugin that treats them differently without changing their imports is not seen. The exit code stays 0 for such a file, as for every file left out; the summary at the end of the output gives their number and names each.
- **A test that fails now and then** is left out once it is caught failing with no mutant on, and a mutant only it reaches is reported as Unconfirmed, not Survived. A test that is not caught, or that a mutant makes fail by chance, can still give a wrong verdict.
- **A timeout is a judgement.** No run is ended sooner than the project's own limit for the test that is running, but a mutant that keeps a hook busy for many times longer than the file takes, or makes several tests each wait for most of their time, and still finishes is called a timeout here.

The full list, with what each one cost on a real project: [docs/limits.md](docs/limits.md).

## Contributing

Node 24 runs the TypeScript sources directly. How to run the tool from a clone, which checks a change has to pass, and where the record behind the design lives are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
