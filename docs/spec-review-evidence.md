# Evidence for spec review

A spec review checks whether the issue explains the observed failure and whether the proposed change addresses it. It can compare a plausible alternative and accept a local fix that covers the supported inputs. An investigation can leave the cause open when it supplies a reproducible failure and a useful diagnostic step.

To give reviews their own source and environment access, configure the project on the host that runs the review. Select an explicit Claude reviewer. Other projects can continue with their existing reviewer settings.

```json
{
  "projects": {
    "example": {
      "repo": "/srv/repos/example",
      "spec": {
        "evidence": {
          "staging": {
            "origin": "https://evidence.example.org",
            "credential_file": "/srv/review-credentials/example-staging.json",
            "access_identity": "example-staging-reader-v1"
          }
        }
      }
    }
  },
  "reviewers": { "spec": [{ "tool": "claude" }] }
}
```

Keep the credential file outside every reviewed repository and give only its owner access. It contains an `access_identity` matching the machine configuration and a `token` issued for the reviewer's read-only service account. Use a new identity when changing the account or permission profile. A rotation for the same account and permissions can retain the identity. The current review holds its approved credential for that run. The review process receives a short-lived read connection.

The evidence service takes the bearer credential on four read routes under the configured environment. For example, staging exposes `GET /staging/deployment`, `GET /staging/configuration`, `GET /staging/runbook`, and `GET /staging/logs?request=<id>`. Successful responses contain `revision`, `reference`, and an optional sanitized `observation`. The service enforces project and environment access. It should return a permission denial for unauthorized reads and exclude secret values from evidence. Configure the HTTPS origin alone. An explicit HTTP port on `127.0.0.1` works for isolated local tests.

Run `devd review spec --card <id> --project <project> --evidence-env <environment>` for the stored issue, or give it a draft file. With one configured environment, the environment argument is optional. The reviewer can inspect only committed source and use the approved evidence reads. The direct review output can contain restricted observations. Devd saves the verdict and redacted evidence reads in an owner-only file under `~/.devd/spec-evidence`. It prints the file path when it records a verdict. Shared history records the verdict and numbered finding severities. The latest authorized attempt must pass for the current issue text and access scope before work can start or resume. For tracked issues, the tracker must still show the configured project.

Run evidence reviews and resume evidence-backed work on the central host that holds the approved account. A worker can resume a legacy session directly when the central host confirms that exact session still uses legacy admission. An ordinary local session can use its matching, locally stored legacy approval when the central host reports no session record or is unreachable. Resolve a central policy or version refusal through the central host. A centrally placed session or a project with locally known evidence requirements needs central admission. On a tracker connection shared with evidence-backed projects, admission checks the card's current project before relying on an existing approval.

For a proposal with multiple approved environments, give the same environment choice to `devd card accept <proposal> --evidence-env <environment>`. A missing choice or unavailable connection leaves the proposal open for another attempt.
