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

The script queries SonarQube on `main` with the existing client, takes the first eligible issue from the scheduler's ranking, writes the handoff manifest to the ledger under `runs/<run-id>/`, and invokes the Fixer (`src/fixer.js`) exactly once. It then prints the outcome plus the run id and the fix branch name. It is read-only against SonarQube: it never pushes, opens pull requests, or changes SonarQube state. Set `SONAR_TOKEN` for private projects.
