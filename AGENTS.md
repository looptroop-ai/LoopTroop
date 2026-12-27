# AGENTS.md

> **Scope:** These instructions are for AI agents working on the LoopTroop source code itself.
> They do not apply to projects you work on *with* LoopTroop.
> "I/me" means the maintainer. If you are an outside contributor, skip the Releases section
> and the website push steps, and open a pull request instead.

## Core Agent Rules

### Documentation
- **Always keep documentation up to date**. Whenever you add, remove, or change functionality, update **all** relevant documentation.
- Only very important things should land in the repository README, on the website, or on the main and Getting Started pages of the docs. If you are not sure, ask me before changing any of these main user-facing parts.
- **"All" includes the website repository** (`looptroop-ai/LoopTroop-Website`), which holds the published docs. It never shows up in this repository's `git status`, so check it separately — that is how every published page kept saying `git clone` and `npm run dev` for four releases after the CLI shipped.
- **Run any command before you document it.** A command in the docs is a promise that it works.
- For any status that is modified, also update:
  - The status description
  - The detailed description (the content shown when clicking the "Details" button)

### Decision Making
- If there are multiple valid ways forward or you are uncertain about the best approach, **ask me for clarification** before proceeding.

### Planning & Scope
- Do **not** spend time making existing projects or tickets backward compatible. Likewise, do not care about previous installs. The project is still in alpha. All installs will be fresh, new, no need for backward compatibility.
- Existing projects/tickets can be deleted if it simplifies the solution.
- Prefer keeping existing projects/tickets when possible, but do not force compatibility.
- You are free to create new tickets or even new projects for testing or implementation purposes.

### Efficiency
- Use **sub-agents** or **parallel agents** whenever it improves efficiency.
- Especially during the **implementation phase** of a plan, leverage sub-agents for parallel work.

### Impact Analysis
- Consider and document how the proposed changes will impact **other parts** of the application.

### Verification & Quality
- After finishing changes, run:
  - Linters
  - Tests (unit + relevant integration)
  - Any other required checks
- Fix **all** failing tests, lint errors, and warnings — even those unrelated to the current task.
- **Aim for 90%+ test coverage** on all modified files and lines; write meaningful unit/integration tests covering edge cases and newly added logic without writing trivial tests just to hit the metric.
- Do **not** perform end-to-end tests or full lifecycle testing. The user will handle these manually.
- For minor changes, avoid full test suites and linting. Only run localized tests and checks.
- **Three kinds of change are never "minor"** and always get the full checks: documentation containing a runnable command, anything under packaging/install/release, and anything containing a version literal.
- **A name a script reads is an interface, not a caption.** `doctor --json` check names, CLI output that another program parses, JSON payload keys: renaming one to read better breaks every consumer, and breaks them silently — a lookup that finds nothing raises no error. Grep for the consumers before renaming, and add a separate display field instead. Nine smokes key on `doctor`'s `install` check alone.


## Git Workflow
- Check if anything new should be added to `.gitignore`.
- **Commit only the files you modified or created** during this session.
- **Stage explicit paths.** **Never** use `git add .`, `git add -A`, `git add -u`, or `git commit -a`.
- **Under no circumstances** should you delete, stage, or touch existing uncommitted files (e.g. other work-in-progress files in the working directory). NO EXCEPTIONS!
- **Always create a detailed commit message** that clearly explains:
  - What was changed; Why it was changed; Key implementation decisions; Any side effects or areas impacted.
- After committing your changes, push to the current branch.
- **`main` here is protected** — a pull request is required, with required status checks, and no fast-forward. So work on a branch and open a PR; you cannot push to `main`.
- **The website repository (which contains the documentations also) is the opposite: commit straight to its `main` and push.** No branch, no pull request, no waiting for a release. Do not ask about this and do not propose protecting it. Also the website and docs should be latest at all times, even if the latest release is different than what is in documentation, new versions are released often so it does not matter if docs are slightly ahead for a couple of hours/day — just make sure they are always up-to-date.
- Ignore dependabot alerts; the maintainer handles them. **Deprecation warnings in CI logs are not dependabot noise** — a green run can still be warning that its actions are about to stop working, and nobody reads warnings on green runs.

### Branches

- **One branch when you start working, one pull request per branch.** Open the PR at the very end, when you have finished.
- **Continuing that work later means more commits on the same branch and the same PR** — never a second PR for the same job.
- **Commit to the branch as you go.** Work left sitting in the working tree gets swept into whatever is committed next.
- **Stacking is for dependent *separate* work, not for continuations.** Only branch off an unmerged branch when the new work is a different concern that cannot stand without the first. Then expect to rebase: this repository squash-merges, so when the base PR lands, its commits are replaced by one new commit and the stacked branch reports conflicts until it is rebased onto the new `main`.
- **Merged means finished.** Both repositories delete the head branch automatically on merge; delete the local copy too. A branch whose PR was closed unmerged gets deleted by hand once its content is confirmed present elsewhere.
- **Before closing a PR as redundant, prove it.** Compare every file against `main` rather than trusting that it looks merged. Closing a PR never deletes its branch, so a wrong call is recoverable — but only if the branch is left alone.

### Releases

When I ask you to cut a release:

1. Make sure everything you want in it is already merged to `main`.
2. **On a new branch** (never on `main`), run `npm run release:bump -- X.Y.Z`. It writes the version, the changelog entry and the release notes.
3. Run `npm run verify:version`, commit, push, open a PR.
4. Wait for the checks, then merge it. `main` does not require a branch to be up to date, so if anything else was merged while the bump was open, bring the branch up to date and wait again: the release workflow does not rerun the tests.
5. Merging the bump to `main` is what starts the release workflow. It builds the binaries, verifies them on all three platforms, and drafts the GitHub release.
6. It then runs to completion unattended — npm, the container image, and, for a stable release, every package channel. **There is no approval prompt.** Merging the bump PR is the approval.
7. After the tag exists, ship the website: point `CLI_SOURCE_REF` in the website repository at the new tag, run `npm run sync:cli` there, and push.
8. A stable tag also dispatches **Published install smoke**, which installs the release from every live feed the way the documentation tells users to, starts it, and removes it again. **It cannot gate the release** — by the time it can say anything the release has shipped — so a failure there means a channel needs repairing, not that the release should be held. Release failures comment on the bump PR. The same workflow runs weekly against the current stable release and opens an issue instead, closing it once the channel recovers. A channel whose publish job failed is never scheduled, so it is reported once, in the release report, rather than twice.

Worth knowing:

- The bump has to be on a branch because the release workflow refuses to run on `main` against a tag that already exists.
- Step 7 comes **after** the tag, not before — `npm run sync:cli` points the website at a published tag, so the tag has to exist first. Docs may run slightly ahead of a release; only the release-time sync waits for it.
- **The rehearsal is the checkpoint, not a gate.** `gh workflow run release.yml --ref <bump-branch> -f dry_run=true` exercises the whole graph up to the first publish. Use it when a release carries anything risky — once npm has a version number it has it forever.
- The `release` environment still restricts deployments to `main` and `v*.*.*` tags, and carries the npm and container-image credentials. The package channels publish from `packaging` instead — Homebrew, Scoop, Chocolatey, WinGet and AUR all use that environment. **Never remove an `environment:` from a publishing job** to simplify something — it is the credential scope, and npm's trusted publisher is pinned to the `release` environment name.
- **The AUR** is expected to show as skipped until it is published. Chocolatey and WinGet now publish on every stable release, and each reports itself as *submitted*: both join a queue somebody else works, so the version reaches those feeds days later. The published install smoke reports a version still in its queue as not run, and as a failure once it has been waiting more than two weeks.

### UI Changes
- Use available agent skills/tools for UI modifications.
- If you need up-to-date documentation (especially for OpenCode or new frameworks), search online.
- for human facing text (like documentation or tooltips in app or other places where users read a text) use https://raw.githubusercontent.com/blader/humanizer/refs/heads/main/SKILL.md as writing style. For code changes or non-user facing do not read this guide.

### Status System Improvements
- When modifying or creating statuses, review previous/high-quality statuses in the project.
- Apply best practices regarding:
  - Strict output formats
  - Better prompts
  - Parsers
  - Any other relevant patterns

### Parsers & Output Repairs
- When repairing a parser or adding a rule to existing parsers:
  - Check if a failure can be resolved by adding extra safe repair rules or by fixing existing rules (repairs must only correct formatting, **never** invent text).
  - Check if these rules can be safely added to other parsers in the same phase or even other phases.
  - If no safe fixes can be applied to the parser, evaluate if the prompt used in this status can be further hardened with minimal modifications.
  - When creating a new rule, inspect how other statuses handle parsing, detailed UI warnings, and repairs, and use them as inspiration.



## Development Environment

- **Primary environment**: WSL
- **Preferred browser**: Thorium

> **Important**: Although the developer mainly uses WSL + Thorium, **this project is OS, projects (users can use all possible programming languages), and terminal agnostic**.
> Do not hardcode WSL-specific paths, commands, or assumptions. All scripts and instructions should work on macOS, Linux, and Windows (PowerShell/WSL) where possible.

- Temporary files - if you need to create scripts or plans that are needed only for a single session, you can create them in the system temp directory and delete them after the session. 


### Changelog Maintenance

- **Always keep `CHANGELOG.md` up to date**. For every change you make, add, remove, modify or optimise the relevant entries in the `## Unreleased` section before committing.
- Structure the `Unreleased` section as follows:
  - **Summary** (at the very top): Add or modify **only a single concise, user-facing line** per bigger or notable change; non-user-facing changes go under Detailed Changes only. This high-level summary will be used for release notes and quick overviews.
  - **Detailed Changes** (immediately below): Provide **more detailed** entries organized under standard category headings (`### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security`, `### Performance`, etc.).
- Write in clear, professional, benefit-oriented language suitable for both users and developers. Focus on human-readable changes rather than raw commit messages.
- No need to write to `Unreleased` when the only change was a dependency version update, unless it is a major version.
