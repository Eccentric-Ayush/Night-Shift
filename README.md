# Night Shift Quality Gate

A dependency-free Node.js utility app used to exercise the Omega/SonarQube fix workflow.

## Commands

```sh
npm test
npm start greeting "Ada Lovelace"
npm start slug "Night Shift"
```

The app exports twelve small text and formatting utilities. Each utility has one deliberate, side-effect-free unused local variable so that SonarQube can report one isolated, low-severity maintainability issue per module.

See `docs/seeded-sonar-issues.md` for the seed inventory and expected acceptance behavior.

## Running one fix

```sh
npm run run-one
```

The script queries SonarQube on `main` with the existing client, takes the first eligible issue from the scheduler's ranking, writes the handoff manifest to the ledger under `runs/<run-id>/`, and invokes the Fixer (`src/fixer.js`) exactly once. When the fix is retained, it publishes it through the Publisher (`src/publisher.js`): the fix branch is pushed, a pull request is opened, and the SonarCloud PR analysis decides the outcome. It then prints the outcome plus the run id, the fix branch name, the PR URL and the final disposition (`pr_open`, `verified`, `rejected` or `unverified`). It is read-only against SonarQube and never merges or force-pushes; the GitHub token comes from `GITHUB_TOKEN` and is never logged. Set `SONAR_TOKEN` for private projects.
