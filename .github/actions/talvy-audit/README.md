# Talvy Audit GitHub Action

Run `talvy audit` in pull requests and CI workflows, render a Markdown summary, keep a single sticky PR comment up to date, and fail the job when findings meet your severity threshold.

The action works with Talvy v0.6 through 0.9.0, including database apps, static HTML sites, client-action apps, and hybrid apps. When the installed `@talvy/cli` supports `--format markdown`, the action uses that output directly and adds the sticky comment marker and CI policy status. On older versions without `--format markdown`, it formats the `--json` report into Markdown automatically.

## Quick start

Add `.github/workflows/talvy-audit.yml` to your repository:

```yaml
name: Talvy Audit

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Run Talvy audit
        uses: MarcosCamara01/talvy/.github/actions/talvy-audit@main
        with:
          working-directory: "."
          fail-on: critical
```

## Monorepo example

Sticky comments are scoped by `working-directory`, so auditing multiple apps in the same pull request updates one comment per app without overwriting the others:

```yaml
jobs:
  audit:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        app:
          - apps/web
          - apps/admin
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Audit ${{ matrix.app }}
        uses: MarcosCamara01/talvy/.github/actions/talvy-audit@main
        with:
          working-directory: ${{ matrix.app }}
          talvy-version: "0.9.0"
          fail-on: high
```

## Advisory mode (never fail CI)

Set `fail-on: none` to post the audit summary on pull requests without blocking merges:

```yaml
      - name: Audit app (advisory)
        uses: MarcosCamara01/talvy/.github/actions/talvy-audit@main
        with:
          working-directory: apps/web
          fail-on: none
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `working-directory` | `.` | Path to the application, static site, or client-action directory passed to `talvy audit --dir`. |
| `talvy-version` | `latest` | Version or npm dist-tag of `@talvy/cli` to install (for example `0.9.0`, `0.8.1`, `latest`, or `next`). |
| `fail-on` | `critical` | Minimum finding severity that fails the job: `none`, `critical`, `high`, or `medium`. |
| `url` | `""` | Optional live page URL passed to `talvy audit --url`. |
| `comment` | `true` | Post or update a sticky pull request comment when running on a pull request. |
| `comment-author` | `github-actions[bot]` | Set this to the login that posts comments when using a custom token. |
| `github-token` | `${{ github.token }}` | Token used for GitHub API comment requests. |

### How `fail-on` maps severities

| `fail-on` | Fails when the audit reports |
| --- | --- |
| `none` | Never fails on audit findings. |
| `critical` | Any `critical` finding (for example, exposed credentials or confirmed missing row scope). |
| `high` | Any `critical` or `high` finding (including v0.6 `exposure-*` and `isolation-*` warnings). |
| `medium` | Any `critical`, `high`, or `medium` finding (all actionable audit steps). |

When an audit cannot judge the app (`score: null`), the summary reports **Not judged** with every coverage gap rather than pretending the audit passed.

## Outputs

| Output | Description |
| --- | --- |
| `score` | Numeric score (`0` to `100`) or `not-judged`. |
| `status` | `passed`, `failed`, or `not-judged`. |
| `critical-count` | Count of `critical` findings. |
| `high-count` | Count of `high` findings. |
| `medium-count` | Count of `medium` findings. |
| `gate-passed` | `true` when the `fail-on` policy passed, otherwise `false`. |
| `report-path` | Path to the generated JSON audit report. |
| `markdown-path` | Path to the rendered Markdown report. |

## Permissions

- `contents: read` is required to check out the repository.
- `pull-requests: write` is required to post or update sticky pull request comments. On fork pull requests with a read-only token, the action logs a warning and still writes the report to the workflow job summary.
