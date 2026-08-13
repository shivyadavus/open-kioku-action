# Open Kioku evidence action

Run a local Open Kioku preflight in GitHub Actions and attach a concise evidence
artifact to the workflow run. By default, the artifact contains no source
snippets and redacts repository paths to file shapes.

The action requires an `open-kioku` npm release that supports `ok preflight`.
It exits before indexing if the selected CLI version is not compatible.

```yaml
name: Open Kioku evidence

on:
  pull_request:

permissions:
  contents: read

jobs:
  evidence:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: shivyadavus/open-kioku-action@v1
        with:
          task: "change token expiration"
          verify: true
```

## What it produces

The uploaded `open-kioku-evidence` artifact contains:

- `evidence.json`: CLI version, commit SHA, index hash, preflight hash, redacted
  changed-file shapes, preflight decision, validation exit statuses, and caveats.
- `summary.md`: a short reviewable summary suitable for a workflow-job summary.

The action indexes the checked-out revision locally. It does not upload source
snippets. Set `reveal-paths: true` only when repository-relative paths are safe
to include in the workflow artifact.

`verify: true` runs the validation commands selected by the local preflight and
records only command names and exit statuses; their output is not copied into the
artifact. Use `verify: false` when the workflow should only produce planning
evidence.

## Optional pull-request comment

Comments are off by default. To enable one, add only the required permission and
pass the workflow token explicitly:

```yaml
permissions:
  contents: read
  pull-requests: write

- uses: shivyadavus/open-kioku-action@v1
  with:
    task: "change token expiration"
    comment: true
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

The action updates one marked comment rather than adding a new comment on every
run. Avoid `pull_request_target` for untrusted pull requests.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `task` | required | Task passed to `ok preflight`. |
| `working-directory` | `.` | Repository-relative directory to index. |
| `version` | `latest` | npm version or tag of `open-kioku`. |
| `verify` | `false` | Run validation commands selected by preflight. |
| `reveal-paths` | `false` | Include paths instead of redacted shapes. |
| `artifact-name` | `open-kioku-evidence` | Artifact name. |
| `retention-days` | `14` | Artifact retention period. |
| `comment` | `false` | Add/update a pull-request comment. |
| `github-token` | empty | Token used only for optional comments. |

## Development

```sh
npm test
npm run check
```
