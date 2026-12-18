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
