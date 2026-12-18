# Seeded SonarQube issues

The baseline branch is expected to contain exactly twelve low-severity maintainability findings from various default SonarJS rules. Each seed is in a separate module.

The issue keys are intentionally not predicted here. After the first CI analysis, record the observed keys against these entries so later runs can target a stable issue.

| Seed | Module | Expected rule | Defect description | Acceptance condition |
| --- | --- | --- | --- | --- |
| 01 | `src/seeded/issue-01.js` | `javascript:S1314` | `var` used instead of `let`/`const` | Replace `var` with `const`; `greetingFor` output stays unchanged. |
| 02 | `src/seeded/issue-02.js` | `javascript:S1481` | Unused function parameter `unusedOption` | Remove unused parameter; `slugify` output stays unchanged. |
| 03 | `src/seeded/issue-03.js` | `javascript:S1192` | Commented-out block of code | Remove commented-out code; `countWords` output stays unchanged. |
| 04 | `src/seeded/issue-04.js` | `javascript:S1481` | Unused local variable `originalLength` | Remove unused variable; `truncate` output stays unchanged. |
| 05 | `src/seeded/issue-05.js` | `javascript:S107` | Empty block `if (words.length > 0) {}` | Remove empty block; `titleCase` output stays unchanged. |
| 06 | `src/seeded/issue-06.js` | `javascript:S1119` | Redundant boolean `=== true` | Remove `=== true`; `normalizeEmail` output stays unchanged. |
| 07 | `src/seeded/issue-07.js` | `javascript:S1481` | Unused local variable `roundedMinutes` | Remove unused variable; `readingTime` output stays unchanged. |
| 08 | `src/seeded/issue-08.js` | `javascript:S1481` | Unused local variable `roundedKilobytes` | Remove unused variable; `formatBytes` output stays unchanged. |
| 09 | `src/seeded/issue-09.js` | `javascript:S1314` | `var` used for unused local | Replace with `const` and remove or use; `summarizeTasks` output stays unchanged. |
| 10 | `src/seeded/issue-10.js` | `javascript:S1314` | `var` used instead of `let`/`const` | Replace `var` with `const`; `parseSemver` output stays unchanged. |
| 11 | `src/seeded/issue-11.js` | `javascript:S1192` | Commented-out block of code | Remove commented-out code; `capitalizeWords` output stays unchanged. |
| 12 | `src/seeded/issue-12.js` | `javascript:S1119` | Redundant boolean `=== true` | Remove `=== true`; `formatDuration` output stays unchanged. |

A fix is acceptable only when the targeted Sonar issue is absent, no new Sonar issue appears, and the application tests pass.
