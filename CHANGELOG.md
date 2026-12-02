# Changelog

## 1.4.0

- Added Codex alongside Claude Code, with CLI sign-in, independent model/effort settings, and provider-aware queue, connection, and recovery behavior.
- Added bulk and individual retry actions in Needs attention, including live PR checks and progress/error summaries.
- Increased the default Git fetch timeout to five minutes and made it configurable from one to five minutes.
- Added completed-turn validation, read-only Codex execution, portable source references, and provider-specific retry budgets that preserve attempt logs.
- Expanded automated coverage for provider switching, migrations, cancellation, publishing, retry races, partial failures, and the browser/packaged app.

- Refreshed vulnerable build dependencies and expanded source/installer credential checks.

See [1.4.0 release notes](docs/releases/1.4.0.md) for setup and upgrade details. The unpublished 1.3.2 timeout changes are included in 1.4.0.

## Earlier releases

See [1.3.1](docs/releases/1.3.1.md), [1.3.0](docs/releases/1.3.0.md), [1.2.0](docs/releases/1.2.0.md), [1.1.0](docs/releases/1.1.0.md), and the [GitHub release history](https://github.com/naveed-niazi/review-studio/releases).
