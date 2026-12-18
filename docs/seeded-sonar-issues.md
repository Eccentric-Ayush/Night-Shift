# Seeded SonarQube issues

The baseline branch is expected to contain exactly twelve low-severity maintainability findings from various default SonarJS rules. Each seed is in a separate module.

The issue keys are intentionally not predicted here. After the first CI analysis, record the observed keys against these entries so later runs can target a stable issue.

| Seed | Module | Expected rule | Defect description | Acceptance condition |
| --- | --- | --- | --- | --- |
| 01 | `src/seeded/issue-01.js` | `javascript:S1481` | Unused local variable `unusedLocal` | Remove unused variable; `greetingFor` output stays unchanged. |
| 02 | `src/seeded/issue-02.js` | `javascript:S1481` | Unused local variable `unusedVariable` | Remove unused variable; `slugify` output stays unchanged. |
| 03 | `src/seeded/issue-03.js` | `javascript:S1128` | Unused import `node:path` | Remove unused import; `countWords` output stays unchanged. |
| 04 | `src/seeded/issue-04.js` | `javascript:S1128` | Unused import `node:fs` | Remove unused import; `truncate` output stays unchanged. |
| 05 | `src/seeded/issue-05.js` | `javascript:S125` | Commented-out block of real code | Remove commented-out code; `titleCase` output stays unchanged. |
| 06 | `src/seeded/issue-06.js` | `javascript:S1186` | Empty function body `validateFormat` | Remove empty function; `normalizeEmail` output stays unchanged. |
| 07 | `src/seeded/issue-07.js` | `javascript:S1066` | Nested `if` inside `if` (mergeable with `&&`) | Merge conditions with `&&`; `readingTime` output stays unchanged. |
| 08 | `src/seeded/issue-08.js` | `javascript:S1066` | Nested `if` inside `if` (mergeable with `&&`) | Merge conditions with `&&`; `formatBytes` output stays unchanged. |
| 09 | `src/seeded/issue-09.js` | `javascript:S3358` | Nested ternary expression `tasks.length === 0 ? "empty" : completed === tasks.length ? "complete" : "partial"` | Flatten ternary; `summarizeTasks` output stays unchanged. |
| 10 | `src/seeded/issue-10.js` | `javascript:S3358` | Nested ternary expression `isStable ? "stable" : version.includes("alpha") ? "alpha" : "beta"` | Flatten ternary; `parseSemver` output stays unchanged. |
| 11 | `src/seeded/issue-11.js` | `javascript:S1186` | Empty function body `noop` | Remove empty function; `capitalizeWords` output stays unchanged. |
| 12 | `src/seeded/issue-12.js` | `javascript:S125` | Commented-out block of real code | Remove commented-out code; `formatDuration` output stays unchanged. |

A fix is acceptable only when the targeted Sonar issue is absent, no new Sonar issue appears, and the application tests pass.
