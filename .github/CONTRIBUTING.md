# Contributing to LoopTroop

Thanks for helping improve LoopTroop. Contributions, bug reports, documentation fixes, workflow feedback, and focused feature ideas are welcome.

LoopTroop is early alpha software. It is useful today, but reports that include clear context, exact steps, logs, and expected behavior are especially valuable.

## Project context

LoopTroop is a local GUI orchestrator for repo-scale AI coding work. It plans tickets with LLM councils, breaks work into beads, runs OpenCode in isolated Git worktrees, and keeps human approval gates around important transitions.

Because LoopTroop can run coding agents with broad local permissions, avoid sharing secrets or private repository content in public issues. When testing runtime behavior, use a disposable VM, sandboxed development environment, or a repository you are comfortable modifying.

Selected projects are trusted code, including their local Git configuration.
Preserve `core.sshCommand` for custom SSH setups; do not describe remote Git
checks as sandboxed or assume a repository-local wrapper is inert metadata.

## Ways to contribute

- Report bugs with steps to reproduce and relevant logs.
- Suggest workflow improvements for ticket planning, approvals, execution, retries, or review.
- Improve documentation when behavior is unclear or has drifted from the implementation.
- Submit focused pull requests that fix one problem or add one clearly scoped improvement.

## Where help is welcome

- Reproducible bug reports with steps, expected behavior, and relevant logs.
- Documentation corrections when instructions are unclear or differ from current behavior. Published docs live in the [LoopTroop-Website repository](https://github.com/looptroop-ai/LoopTroop-Website).
- Platform and installation feedback from macOS, Linux, and Windows, including the install channel and environment where a problem occurred.
- Focused fixes for a specific bug or usability problem, with checks that demonstrate the fix.

## Before starting a larger change

Discuss substantial features and architectural changes in an issue or [GitHub Discussion](https://github.com/looptroop-ai/LoopTroop/discussions) before starting implementation. Describe the problem and proposed scope so maintainers can confirm the direction before you invest time.

Keep pull requests focused. Submit unrelated refactors separately. The [roadmap](../ROADMAP.md) describes possible directions; a listed idea still needs an agreed scope before implementation.

## Local setup

```bash
git clone https://github.com/looptroop-ai/LoopTroop.git
cd LoopTroop
npm install
npm run dev
```

Open `http://localhost:5173` after the dev server starts. The tests need Git 2.28 or newer: their fixture repositories are created with `git init --initial-branch`.

Running the stack over a tunnel or a remote link? The dev server sends every
source file as a separate request, and each one pays the round trip. Serve the
built bundle instead:

```bash
LOOPTROOP_DEV_FRONTEND=preview npm run dev
```

The URL, backend, and ports stay the same, but the frontend is built once and
served as a bundle. Hot reload is the trade: code changes need a restart. Use
it when you are running LoopTroop rather than developing it; leave it unset
otherwise.

Useful commands:

```bash
npm run lint
npm run typecheck
npm run test
npm run test:coverage
```

`npm run test:coverage` runs all four Vitest projects, writes `coverage/lcov.info` and `coverage/coverage-summary.json`, and prints a text report. The command fails below 90% global line coverage or 80% branch coverage. CI runs it in the Ubuntu toolchain test lane, the required `Test (ubuntu-latest, toolchain floor)` check, and keeps the files as a seven-day artifact. A separate OIDC Codecov job uploads LCOV and reports project and patch status; Codecov is not a required gate.

`npm run dev` also points git at `.githooks/` (`npm run hooks` does only that). Its pre-push hook runs `npm run lint` and `npm run typecheck`, two of the checks the required Verify job runs, before every push that updates a branch. It checks the files in the current checkout, uncommitted edits included, rather than the pushed commits. To skip it for one push, use `git push --no-verify`. It does nothing in CI or in a checkout without its dependencies installed, and it changes nothing when `core.hooksPath` is already set, when `.git/hooks` holds hooks of your own, or when this folder is not the top of its own git repository. It is not an install script, because npm 12 would then warn everyone who installs the published package from a tarball.

`typecheck` runs two projects: the application (`tsconfig.json`) and the root
`tests/` directory (`tsconfig.tests.json`). They are separate so that adding a
test cannot change the compiler settings the application is checked under. A
test that imports one of the plain-ESM scripts under `scripts/` reads its types
from the `.d.mts` file beside it; keep the two in step.

For code changes, run the relevant linting, typechecking, and tests for the area you touched.

Changes to CLI or process behavior also belong in the website's CLI and
operations docs. Keep process-safety notes explicit about identity checks,
forceful Windows termination, and platform limits; do not promise lifecycle
behavior that was not verified.
For workflow recovery documentation, distinguish a local cancellation request
from confirmed remote stopping. Keep unconfirmed session ownership visible and
retryable, and say that restart recovery needs the project database or its
session-ownership marker, `runtime/opencode-pending-sessions.json`. That marker
contains the durable session IDs; cancellation's separate private runtime marker is
`.ticket/runtime/cancellation-pending.json`: it is written before cleanup,
treated as pending when malformed or unreadable, and removed only after
terminal cleanup through the contained ticket-file helper. It records a stop
request but does not identify or recover a remote session. If both storage
layers are unavailable, only the current process guard remains. Interview
examples must include a positive `batchNumber` and
explain that missing or invalid values fail schema validation while valid stale
values are rejected before mutation. Automatic bead-response continuation
within each bead iteration is bounded by a finite `maxIterations`; `0` means
unlimited for that path. User-facing Continue across workflow phases is
separate.

## Documentation and changelog

Keep documentation updated with behavior changes. Published documentation lives in the public [LoopTroop-Website repository](https://github.com/looptroop-ai/LoopTroop-Website), while the canonical application changelog lives in `CHANGELOG.md`.

For every change you make, add a concise entry under `## Unreleased` in `CHANGELOG.md`; non-major dependency updates are the only exception. Use the existing Summary and Detailed Changes structure. Documentation changes should be submitted to the website repository as a companion update when relevant.

When reporting interrupted writes, startup recovery, or Manual QA evidence issues, keep the diagnostic and owning artifact paths, and preserve the relevant `.proof`, `.recovery`, `.recovery.write-*`, retained `.remove-*`, or SQLite lock sidecars until their role is known. An orphan YAML or whole-file JSONL temp without a matching proof, including an empty JSONL temp, is warned about and left unpromoted; only an in-progress fallback whose `.recovery` ownership or completeness cannot be verified raises `RECOVERY_BLOCKED` and stops startup. The persistent SQLite lock database is outside transient cleanup, while selected runtime/temp roots and explicit worktree deletion have their own removal scope.

OpenCode step-cap conflicts preserve the edited root config and restore
sidecar, refusing only a destructive reset that would overwrite them; a later
bead may continue without a fresh cap when no reset is needed, with valid marker
evidence excluding the root config from delivery. Protected Git-hook validation
uses an identity-bound marker; invalid or escaped markers fail before recovery
writes, and unknown untracked additions remain until attribution is resolved.
Do not claim native-platform or lifecycle verification beyond the evidence for
the change.

**When a release changes an install path, a command, a flag or a channel, the website repository ships in the same batch.** The published documentation lives in `looptroop-ai/LoopTroop-Website`, so nothing in this repository's CI can notice when it falls behind. It did, for four releases, while every page still opened with `git clone` and `npm run dev`. Two automated guards now catch part of it (`verify:site` requires Getting Started to lead with an install command, and `sync:cli --check` fails when the CLI reference drifts from `USAGE`), but neither knows about a new channel or a changed flag. This repository now also exposes `node scripts/docs-install-catalog.mjs`, which prints the published-smoke install table as JSON so the website can verify its consolidated installation docs against the channels and commands this repository actually ships. Bumping `CLI_SOURCE_REF` in the website's `scripts/sync-cli-reference.mjs` to the new tag's full commit SHA, and re-running `npm run sync:cli`, is part of shipping a release.

If website CI must verify that catalog before a release tag exists, use an
immutable app commit that contains the catalog, check out that same ref in the
website job, and fail closed when the catalog is missing. Do not replace the
source pin with a branch or silently fall back to a reduced catalog.

Release jobs verify the npm tarball, the matching `package-lock.json`, the
managed-channel bundle, installer scripts, binaries, and checksums as one
manifest. Container builds install the released tarball with its lockfile using
`npm ci --ignore-scripts --omit=dev`; the finished multi-architecture index is
attested and each image records its installed package versions. Registry fetches
use three retries bounded to 10 to 60 seconds. Dependency and build jobs that do
not publish lack attestation and OIDC permissions; the container build-and-push
job retains the release environment, `packages: write` permission and registry
login needed to publish images. Finished-index attestation runs in a separate
download-only job. Git and package-feed credentials are scoped to the single
invocation that needs them. Release scripts reject unknown flags and positional
arguments, while published smoke checks read `doctor --json`'s structured
`checks[].install.channel` and `checks[].install.upgradeCommand` fields instead
of display prose.

npm scans new publications before making them available for installation. The
release verifier polls for roughly 30 minutes after publishing. Each polling metadata
read has a 15-second fetch timeout and no npm retries; the polling loop retries
at 15-second intervals and checks its 30-minute deadline before each read.
The job has a 40-minute timeout shared by setup, publication, and verification.
An accepted publish can still time out while npm is processing it. Once the
registry serves the version, rerunning the original
npm job reuses its verified artifact and checks the registry's integrity and
dist-tags before finalization. Container tagging and repair use sparse
checkouts that include the shared executable resolver needed by Docker tooling.
Release detection and container repair accept npm's one-item array responses
alongside its earlier JSON shapes. Detection validates integrity and dist-tags
before deciding whether publication needs to resume. Container repair moves
floating tags only when npm's dist-tags and published versions authorize them;
invalid or ambiguous response shapes stop the repair.
See [npm's publication scan announcement](https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/).

Standalone binary jobs use Node `v26.15.1`'s native `--build-sea` builder. This is
an embedded-runtime pin only. Application, package and container jobs run the
toolchain pin in `.nvmrc`, which sits above the `engines.node` floor users are
held to. Workflows read it with `node-version-file: .nvmrc` rather than typing
the number, so changing `.nvmrc` moves every one of them; only the Dockerfile's
two `FROM node:` lines repeat it. If that embedded runtime changes, review Node's release
schedule and security maintenance separately, and preserve the CommonJS asset
bundle, disabled code cache and disabled snapshot settings across all four
binary target lanes.

Renovate (`.github/renovate.json`) opens every dependency update as a pull
request, and none of them merges itself: a person, or an agent acting for one,
reviews and merges each. Updates below a major arrive in a few grouped pull
requests: what ships to users (runtime dependencies and the frontend Vite
bundles), dev tooling, CI actions with container base-image digests, and CI
tools. Bun, pnpm, Yarn and the OpenCode test lane share the CI-tools group for
patch and minor updates; their major updates stay separate per package. Yarn
stays on Classic, and the OpenCode lane stays on OpenCode 2. The weekly lockfile
refresh covers the root lockfile and all four CI-tool lockfiles in one pull
request.

Pull requests that need a hand edit or move together stay on their own: esbuild,
Drizzle, the toolchain (`.nvmrc`, `packageManager` and the
Dockerfile base), the Node floor, the weekly lockfile refresh and security
fixes. A major arrives alone unless its packages have to move together: React
with react-dom and their types, Vite with its React plugin, the Drizzle pair,
Tailwind with its Vite plugin, node with npm, and the families Renovate's
built-in presets keep together (CodeMirror, Radix, ESLint, and the upload and
download artifact actions). At most ten are open at once, and security fixes
open even past that.

CI tools use exact-pinned manifests and integrity lockfiles, with package
lifecycle scripts disabled. The setup helper places verified native binaries
on the normal PATH and checks that they run. Windows Bun uses its native
binary directory; OpenCode retains its npm shim so the Windows tests exercise
that launcher. CI does not add trusted-executable directory overrides.

The production container uses the npm bundled in its digest-pinned Node image.
The root `packageManager` pin declares the npm toolchain for repository
dependency installs, and `scripts/pin-npm.mjs` enforces its reviewed policy in
CI. The container install uses the release lockfile with lifecycle scripts
disabled, so it does not download a second npm version.

Renovate rebases its pull requests only when they conflict with `main`. A
rebase used to follow every merge, and each one was a full CI run, mostly for
pull requests that would be rebased again before anyone merged them. `main`
does not require a branch to be up to date, so a Renovate pull request that has
fallen behind can be merged once its checks are green, and the push to `main`
then tests the merged code in full. To test against the current `main` first, as
for a second lockfile update after another has merged, tick the rebase box in
its description and wait for its checks. Do not press GitHub's *Update branch*:
that commit is yours, not Renovate's, and Renovate stops maintaining a branch
someone else has committed to.

Renovate raises `engines.node` on its own, to the newest Node release that has
been out for 90 days within the same major. Everything but the merge happens
without you.
`.github/workflows/renovate-node-floor.yml` writes the new floor into every file
that states it. Any pull request that changes the floor, Renovate's or yours,
fails the required Verify check until
[winget](https://github.com/microsoft/winget-pkgs/tree/master/manifests/o/OpenJS/NodeJS/LTS),
[Chocolatey](https://community.chocolatey.org/packages/nodejs-lts),
[Scoop](https://github.com/ScoopInstaller/Main/blob/master/bucket/nodejs-lts.json)
and [Homebrew](https://formulae.brew.sh/formula/node@24) all offer the new
version, because winget can trail a Node release by weeks and a floor above it
breaks the Windows install instructions. The same workflow re-runs whatever
failed on Renovate's pull request once a day, or, once a run is too old for
GitHub to re-run, ticks the pull request's rebase box so every check starts
afresh, so it is green by the time you look. Merging it is yours, like every
other Renovate pull request. It gets no changelog line, like any other non-major
update. Within a day of the merge, the website's *Follow LoopTroop main*
workflow writes the new floor into its pages and publishes them.

A new major is never raised automatically, because moving to one drops every
user still on the previous line. Do it by hand: change `engines.node`, then run

```bash
node scripts/sync-node-floor.ts
node scripts/check-node-feeds.ts
```

The website follows the new number on its own, but not sentences that name the
old major in words, so read its pages for those.

The floor cannot go below the oldest Node the npm in `packageManager` supports,
because the declared-floor test lanes install dependencies on it.

## Continuous integration

CI runs once for each commit of a pull request, and once for each push to
`main`. A branch with no pull request yet runs nothing on push; to test it
anyway, run `gh workflow run ci.yml --ref <branch>`. A pull request with a merge
conflict runs nothing either, because GitHub makes no merge commit to test:
its checks wait until the conflict is resolved. A newer commit cancels a pull
request's older run; a run on `main` always finishes.

- A merge is not tested twice. `main` only takes a pull request whose
  `Packaging` check passed, so when `main` has not moved since, a merge holds
  exactly the code that pull request's last run tested. On a push to `main`,
  the `Merge check` job asks the GitHub API whether that is so: the merged code
  matches the pull request's last commit, nothing under `.github` changed, that
  commit's newest run passed every job, and its coverage report has not
  expired. If it is, the run hands that coverage report to Codecov for the
  merge commit and skips everything else. Any other push, or an API error, gets
  a full run. A full run on `main` every Monday at 03:37 UTC refreshes the npm
  cache and the Windows test timings, and runs every test again in a new random
  order.
- `Packaging` decides whether a pull request can merge. It waits on every job
  except the Codecov upload and the advisory early-warning lane, which tests
  the next Node major and does not run on pull requests. A job added to the workflow is gated once it is in
  Packaging's `needs`, and a test fails if it is missing. It also reads every
  job's own result, because GitHub reports a matrix as passed when one of its
  legs never got a machine.
- Every Mac and Windows job, and the test matrix with its Ubuntu lanes, waits
  for `Install check (ubuntu)`, which installs the dependencies, builds the
  client and checks the third-party notices. A commit that cannot install
  fails there, before it holds any Mac or Windows machine.
- A pull request asks for two Mac jobs: the toolchain-floor tests and the
  install smoke test. The declared-floor tests and the standalone binary on
  macOS run weekly, on `gh workflow run ci.yml --ref <branch>`, and on a push
  to `main` that was not already tested.
- Each Windows test lane runs on three machines. The split follows the per-file
  times `main` recorded on its last full run, at most a week old, taken once
  per run by the install check so all shards split the same way, and
  `Test (windows-latest, <lane> floor)` passes only if every shard passed and
  together they ran every test file exactly once.
- The Ubuntu declared-floor lane runs the tests in a shuffled order, to catch a
  test that only passes, or only fails, after another one. The seed is the run
  id, shown in the job summary; reproduce a failure with
  `npx vitest run --sequence.shuffle --sequence.seed=<seed>`.
- A job that GitHub never gave a machine to is re-run automatically, at most
  three times, by `rerun-unacquired.yml`, unless a newer commit already replaced the
  run. Nothing that failed on its own is re-run: a failure is a finding. A gate
  that failed only because such a job never ran is re-run with it, and an
  advisory job's failure (Codecov, the next-Node lane) does not stop that.
- Verify lints the workflows with actionlint and audits them with zizmor. A
  zizmor finding fails the check unless `.github/zizmor.yml`, or a
  `# zizmor: ignore[...]` comment beside the line, excuses it with a reason.

## Issues

Before opening an issue, please check whether a similar issue already exists.

For bug reports, include:

- What you were trying to do.
- What happened.
- What you expected to happen.
- Steps to reproduce the problem.
- Your OS, Node.js version, browser, and OpenCode/provider context when relevant.
- Relevant logs or screenshots, with secrets removed.

For feature requests, describe the problem first, then the change you think would help.

## Pull requests

Keep pull requests focused and easy to review. A good pull request usually includes:

- A short summary of what changed.
- Why the change is needed.
- Notes about affected workflow areas.
- Tests or checks you ran.
- Documentation and changelog updates when relevant.

Avoid mixing unrelated refactors with behavior changes. If a change affects ticket statuses, artifacts, parsers, prompts, or workflow transitions, explain the impact clearly in the pull request.
