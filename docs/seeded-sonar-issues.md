# Seeded SonarQube issues

The baseline branch is expected to contain exactly twelve low-severity maintainability findings from SonarJS rule `javascript:S1481` (`Unused local variables and functions should be removed`). Each seed is in a separate module, and each unused declaration has no side effects.

The issue keys are intentionally not predicted here. After the first CI analysis, record the observed keys against these entries so later runs can target a stable issue.

| Seed | Module | Expected rule | Unused declaration | Acceptance condition |
| --- | --- | --- | --- | --- |
| 01 | `src/seeded/issue-01.js` | `javascript:S1481` | `trimmedName` | Remove only the unused declaration; `greetingFor` output stays unchanged. |
| 02 | `src/seeded/issue-02.js` | `javascript:S1481` | `slashCount` | Remove only the unused declaration; `slugify` output stays unchanged. |
| 03 | `src/seeded/issue-03.js` | `javascript:S1481` | `characterCount` | Remove only the unused declaration; `countWords` output stays unchanged. |
| 04 | `src/seeded/issue-04.js` | `javascript:S1481` | `originalLength` | Remove only the unused declaration; `truncate` output stays unchanged. |
| 05 | `src/seeded/issue-05.js` | `javascript:S1481` | `firstCharacter` | Remove only the unused declaration; `titleCase` output stays unchanged. |
| 06 | `src/seeded/issue-06.js` | `javascript:S1481` | `domain` | Remove only the unused declaration; `normalizeEmail` output stays unchanged. |
| 07 | `src/seeded/issue-07.js` | `javascript:S1481` | `roundedMinutes` | Remove only the unused declaration; `readingTime` output stays unchanged. |
| 08 | `src/seeded/issue-08.js` | `javascript:S1481` | `roundedKilobytes` | Remove only the unused declaration; `formatBytes` output stays unchanged. |
| 09 | `src/seeded/issue-09.js` | `javascript:S1481` | `taskCount` | Remove only the unused declaration; `summarizeTasks` output stays unchanged. |
| 10 | `src/seeded/issue-10.js` | `javascript:S1481` | `prerelease` | Remove only the unused declaration; `parseSemver` output stays unchanged. |
| 11 | `src/seeded/issue-11.js` | `javascript:S1481` | `wordCount` | Remove only the unused declaration; `capitalizeWords` output stays unchanged. |
| 12 | `src/seeded/issue-12.js` | `javascript:S1481` | `roundedSeconds` | Remove only the unused declaration; `formatDuration` output stays unchanged. |

A fix is acceptable only when the targeted Sonar issue is absent, no new Sonar issue appears, and the application tests pass.
