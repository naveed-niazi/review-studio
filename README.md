# Review Studio

**Automated GitHub pull request reviews with Claude Code or Codex, running from your own machine.**

Review Studio brings your repositories, review queue, custom prompts, and publishing controls into one desktop workspace. Connect your existing GitHub CLI and review-provider accounts, choose repositories, and review PRs in the order that matters to you.

[![CI](https://github.com/naveed-niazi/review-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/naveed-niazi/review-studio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-7460d5.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-43853d.svg)](https://nodejs.org/)

![Review Studio pull request dashboard with target branches, change counts, and review status](docs/screenshots/pull-requests.png)

_All screenshots use fictional repositories and isolated demo data._

## Why Review Studio?

- **One place for PR reviews.** Browse open pull requests, target branches, changed files, review results, and actionable errors across repositories.
- **A queue you control.** Prioritize by dragging, add a specific PR URL, set its review focus, and run up to six reviews concurrently.
- **Choose your review provider.** Use Claude Code or Codex with existing CLI sign-ins, independent model/effort settings, and provider-aware connection checks. Switching providers moves waiting reviews without interrupting active reviews.
- **Retry failures together.** Use **Retry failed reviews** in Needs attention, or retry an individual item. The app rechecks GitHub and reports queued, skipped, and failed items.
- **Your review standards.** Combine shared instructions, repository rules, reusable prompts, and per-PR notes. Toggle checks for tests, analytics, security, and backward compatibility.
- **Approval or automatic publishing.** Inspect a result before posting, or opt into automatic GitHub reviews. A new installation starts paused with approval required.
- **Automatic discovery.** Choose the polling interval and age window. Newly discovered PRs and updated commits can join the queue automatically.
- **Local repository access.** Reuse a clone or browse GitHub repositories and clone from the app. Each review uses an isolated worktree at the exact PR commit.
- **Native Mac notifications.** Get alerts for reviews needing attention, failed operations, network/account problems, and a stopped engine. Dock and menu-bar counts track outstanding items, even with the window closed. [Notification settings](docs/configuration.md#notifications-and-attention-count).
- **Background operation.** The Mac app can stay in the menu bar and offers optional start at login in packaged builds.

Choose **Claude Code** or **Codex** under **Settings & connections → Review workflow → Review provider**. Review Studio uses your selected CLI for analysis and GitHub CLI for repository access. There is no Review Studio account or hosted backend to configure. Review context is sent to Anthropic or OpenAI through the selected CLI; inference is not offline.

## Review and merge from one dashboard

See the latest review verdict and Action line beside each PR, and open the full text with **Latest review**. Filter reviewed changes by verdict, repository, DEV/PROD target, and base branch; open the full review before choosing merge commit, squash, or rebase. Bring outdated branches up to date with **Update with base branch**, then queue a fresh review. Optional repository rules can automatically merge published, current reviews matching an exact base branch and selected non-blocking verdicts. GitHub checks and merge restrictions must pass. Automatic merging starts disabled. See [merge configuration and limitations](docs/configuration.md#reviewed-prs-and-merging).

![Reviewed pull requests with verdict and environment filters](docs/screenshots/reviewed-pull-requests.png)

![Review Studio merge confirmation with latest review and merge method selection](docs/screenshots/merge-review.png)

## Download for Mac

[**Download Review Studio for Apple Silicon**](https://github.com/naveed-niazi/review-studio/releases/download/v1.4.0/Review-Studio-1.4.0-arm64.dmg) · [Release notes and checksums](https://github.com/naveed-niazi/review-studio/releases/tag/v1.4.0)

Requires an Apple Silicon Mac (M-series), macOS 13 or newer, Git, GitHub CLI, and either Claude Code or a compatible Codex CLI. Node.js is bundled in the app; you do not need to install Node.js or clone this repository to use the download. Intel Macs, Windows, and Linux installers are not included.

1. Download the DMG, open it, and drag **Review Studio** into **Applications**.
2. Open the app. It detects existing GitHub CLI, Claude Code, and Codex sign-ins. Install missing CLIs using the links in Settings, then connect your accounts and select your review provider.
3. Add a repository, queue a PR, and start the runner. Reviews require approval before publishing by default.

This download is an **ad-hoc signed, unnotarized preview**, without an Apple Developer ID certificate. macOS may block its first launch. If you trust this download, follow [Apple’s instructions for opening an unidentified developer’s app](https://support.apple.com/en-ie/102445), using **System Settings → Privacy & Security → Open Anyway** after attempting to open it. Start-at-login registration may remain unreliable until Developer ID signing and notarization are configured.

## Run from source

The current desktop target is **macOS**. Browser/server mode is also available. Windows and Linux desktop support has not been validated.

### 1. Install the prerequisites

| Tool                                                 | Requirement                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Node.js](https://nodejs.org/en/download)            | 22.13 or newer, including npm                                                                                                                                |
| [Git](https://git-scm.com/downloads)                 | Available on your PATH                                                                                                                                       |
| [GitHub CLI](https://cli.github.com/)                | `gh`, signed into an account with access to your repositories                                                                                                |
| [Claude Code](https://code.claude.com/docs/en/setup) | Current CLI with `--safe-mode`, `--effort`, and streaming JSON support; an eligible account or API key                                                       |
| [Codex](https://developers.openai.com/codex/cli/)    | Alternative to Claude: current CLI with `exec --json`, `--ignore-user-config`, `--ignore-rules`, and read-only sandbox support; a ChatGPT sign-in or API key |

Only one review provider is required. Review Studio detects existing CLI sign-ins. If needed, connect from **Settings & connections**, or use `gh auth login`, `claude auth login`, or `codex login` in your terminal.

### 2. Launch the app

```sh
git clone https://github.com/naveed-niazi/review-studio.git
cd review-studio
npm ci
npm run desktop
```

If setup needs attention, run `npm run doctor` for Claude or `npm run doctor -- --provider codex` for Codex. These commands perform read-only prerequisite checks. They report readiness without printing account details or credentials.

### 3. Connect a repository and review a PR

1. Open **Repositories → Add repository**. Connect an existing clone, or browse your GitHub account/organization and clone a repository.
2. Set your instructions in **Prompts & rules**. Use repository settings for project-specific requirements.
3. Queue a PR from **Pull requests**, or paste a PR URL and add a focused checklist.
4. Open **Review queue → Start runner**. Review the result, then choose **Approve & publish** when ready.

For ongoing reviews, enable **Automatically queue new and updated PRs** in Settings, set your sync interval and parallel review count, and start the runner. Automatic queueing and automatic publishing are separate settings.

## See the workflow

### Prioritize your review queue

![Review Studio review queue with custom review focus, approval policy, and reorder controls](docs/screenshots/review-queue.png)

### Keep prompts and repository rules together

![Review Studio custom prompt library and default review instructions](docs/screenshots/prompts.png)

Use the [example prompts](examples/prompts/) as starting points. Selecting a saved prompt copies its text into a repository’s rules or a PR’s focus field. Save the form to apply it. Later edits to the library do not change copies already saved elsewhere.

## How reviews work

Review Studio fetches the PR, prepares an isolated Git worktree, and supplies the selected provider with its diff, description, previous feedback, and your configured instructions. Claude uses read-only source tools; Codex uses shell commands inside a read-only sandbox. Review prompts prohibit tests, repository execution, modifications, and publication. Personal hooks and project instructions are isolated from reviews. The app validates the result and saves it locally before publishing according to your policy.

- Reviews are **static analysis**. The app does not install project dependencies, execute tests, or run repository code. The tests toggle checks whether appropriate tests accompany a change.
- Instructions, checks, and publishing policy are captured when a job is queued. Switching providers updates waiting reviews to that provider’s model and effort; active and completed reviews retain their provider attribution. Requeue to apply other updated defaults or repository rules.
- Git downloads allow five minutes per fetch by default, configurable from one to five minutes for slower connections.
- Publishing rechecks the PR’s commit. A review of an outdated commit requires a new review before publication.
- Blocking findings request changes, except on your own PRs where GitHub requires a comment. Other verdicts post comments; they do not submit a formal GitHub approval.
- Pause stops new work while active reviews finish. Eligible failures can recover automatically; Needs attention also offers individual and bulk retries. Publication failures are handled separately to avoid repeating an uncertain publication.

Read [workflow and configuration](docs/configuration.md) for discovery, storage, publishing, and cleanup details.

## Browser mode

```sh
npm run build
npm start
```

Open [localhost:8790](http://127.0.0.1:8790). Keep the server process running. This is a single-user, local application; do not expose its port to the internet.

## Automated builds and releases

Pull requests run CI. Changes affecting the application or packaging also exercise the Mac installer workflow. Every push to `main` builds a tested Apple Silicon installer, available for seven days under the [workflow run’s Artifacts section](https://github.com/naveed-niazi/review-studio/actions/workflows/macos-release.yml).

Public downloads are published from version tags such as `v1.3.0`, after clean-runner builds, tests, package inspection, and checksum verification. Releases include GitHub build provenance. The tag must match `package.json` and point to a commit already on `main`; published versions are never overwritten. See the [release guide](docs/releasing.md).

## Development and contributions

Contributions, bug reports, documentation improvements, and focused feature proposals are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, isolated tests, code structure, and the pull request process.

```sh
npm test
npm run build
npx playwright install chromium
npm run test:ui
```

- [Changelog](CHANGELOG.md)
- [Configuration and troubleshooting](docs/configuration.md)
- [Architecture and extension points](docs/architecture.md)
- [Packaging and release checklist](docs/releasing.md)
- [Report a bug](https://github.com/naveed-niazi/review-studio/issues/new?template=bug_report.yml)
- [Suggest a feature](https://github.com/naveed-niazi/review-studio/issues/new?template=feature_request.yml)
- [Security and privacy](SECURITY.md)

## License

[MIT](LICENSE). You may use, modify, and distribute Review Studio, including commercially, under the license terms. Claude Code, Codex, and GitHub are separate products with their own terms and usage limits. Review Studio is an independent project, unaffiliated with Anthropic, OpenAI, or GitHub.
