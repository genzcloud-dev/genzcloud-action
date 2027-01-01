# GENZCLOUD Deploy Action

**Build. Deploy. Ship.** | Developer Beta | v0.1.0

The official GENZCLOUD GitHub Action **developer preview**. Validate a branch push or trigger a GitHub-source deployment to an existing connected GENZCLOUD project using the scoped public API. No checkout, external action toolkit, CLI install, or package download is needed at runtime.

[Website](https://genzcloud.site/) · [Documentation](https://docs.genzcloud.site/) · [CLI](https://github.com/genzcloud-dev/genzcloud-cli) · [System status](https://genzcloud.site/status)

## What works now

| Mode | Behavior |
| --- | --- |
| `validate` (default) | Runs on a GitHub branch push. Validates the push context and project UUID format, with no secrets, network requests, upload, project ownership check or deployment. |
| `deploy` (explicit opt-in) | Calls the existing project GitHub deployment API using a legitimately issued, currently valid CLI-scoped GENZCLOUD session. This is a credential-dependent preview, not persistent unattended deployment. |

**Important:** the public GENZCLOUD CLI v0.2.1 accepts an already-issued token through the GENZCLOUD_TOKEN environment variable, but has no documented CI token export or long-lived service-token flow. Official CLI device login requires human authorization and the resulting session expires within 12 hours. The Action cannot obtain or refresh a session automatically. Never extract local CLI cache files, browser tokens, cookies, or passwords. A GitHub token is not a GENZCLOUD session. If you do not legitimately have an authorized scoped session from an official issuer, use validation only; durable unattended deployment is blocked until a supported CI credential flow exists.

## Start safely: validate on push

Create a workflow in your **own project repository**, not this Action repository. Put the UUID of your existing GENZCLOUD project into the GitHub repository variable GENZCLOUD_PROJECT_ID. This is a syntax/context check only; it does not confirm project access.

```yaml
name: Validate GENZCLOUD push
on:
  push:
    branches: [main]
permissions: {}
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: genzcloud-dev/genzcloud-action@main
        with:
          project-id: ${{ vars.GENZCLOUD_PROJECT_ID }}
```

For production, replace @main in examples with a verified full commit SHA from the official Action repository. Review and pin the Action before providing any credentials.

## Developer preview: deploy on push

1. Have an approved GENZCLOUD Developer Beta account, an existing authorized project, and a GitHub connection configured through its dashboard.
2. If the platform officially provides you a valid authorized scoped CLI session token for machine use, store it as the GitHub Actions secret GENZCLOUD_TOKEN. Do not use a personal access token from GitHub. The session expires quickly; rotate/revoke it in accordance with the official provider flow. Do not copy it from CLI storage or browser data.
3. Use a protected trusted branch and an environment with appropriate deployment restrictions and approval rules.
4. Add this separate workflow to your own GitHub project repository.

```yaml
name: Deploy GENZCLOUD (credential-dependent preview)
on:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: genzcloud-main
  cancel-in-progress: false
jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    environment: genzcloud-preview
    steps:
      - name: Deploy existing authorized project
        id: deploy
        uses: genzcloud-dev/genzcloud-action@main
        with:
          project-id: ${{ vars.GENZCLOUD_PROJECT_ID }}
          mode: deploy
          token: ${{ secrets.GENZCLOUD_TOKEN }}
          wait: 'true'
```

Before enabling deploy mode, configure that GitHub environment and secret intentionally. The workflow becomes blocked when its short-lived session expires. The Action never grants access or signs in on your behalf.

The API accepts repository and **branch name**, not an immutable Git commit SHA. GENZCLOUD builds the branch contents available when its worker fetches them; a later push may change the branch tip. This Action is not a commit-pinned deployment or exactly-once deployment system. Do not blindly re-run failed or timed-out deployment jobs; check the GENZCLOUD dashboard first because the request may already have been accepted.

## Inputs and outputs

| Input | Required | Description |
| --- | --- | --- |
| project-id | Yes | Existing authorized project UUID |
| mode | No | validate (default) or explicit deploy |
| token | Deploy only | Authorized scoped session; GitHub Actions secret |
| wait | No | true (default) or false; ignored in validate mode |

`steps.deploy.outputs.deployment-id` is the accepted deployment UUID, if any. `steps.deploy.outputs.status` is validated for validation-only or the recognized deployment state, with unknown states reported safely as unknown. A waiting job succeeds only when the deployment becomes live, and fails on other terminal states or a 15-minute deadline. When wait is false, success means the server accepted the request, not that the website is live.

## Security and scope

- Requests are restricted to the official GENZCLOUD HTTPS origin and carry matching Origin on mutations.
- No request body, token, raw error response, server logs, or authorization headers are printed. Only fixed messages and validated outputs are emitted.
- No shell execution or interpolation of branch/repository names, and no checkout or execution of the pushed code by the Action itself.
- Refuses pull_request, pull_request_target, tag pushes, branch deletion, manual and other non-branch-push events. The actual pushed repository and branch come from verified GitHub context, not arbitrary user inputs.
- Use a protected branch, dedicated environment, least privilege (permissions: {}), and a pinned Action revision before providing an authorized secret. GitHub secrets and workflows remain under the repository owner's control.
- The server enforces project ownership, approved developer access, GitHub connection, upload/deployment quotas, scanning and rate limits. No automatic retries, bypasses, or service-token issuance.

General backend runtimes and payments remain disabled during Developer Beta. This public source is not a GitHub Marketplace listing and no open-source license grant is implied.

## Develop and test

Requires Node.js 24. For JavaScript action metadata, see [GitHub's official reference](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax).

```sh
npm run check
npm test
```

Tests run the real validation entry point in a synthetic GitHub push context and exercise deploy mode with in-process mock HTTP responses. They never access production, create deployments, or use real credentials. CI tests the source on Windows, Linux and macOS.
