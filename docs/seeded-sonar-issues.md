# Seeded SonarQube issues

The baseline branch is expected to contain exactly twelve low-severity maintainability findings from various default SonarJS rules. Each seed is in a separate module.

The issue keys are intentionally not predicted here. After the first CI analysis, record the observed keys against these entries so later runs can target a stable issue.

| Seed | Module | Expected rule | Defect description | Acceptance condition |
| --- | --- | --- | --- | --- |
| 01 | `src/seeded/issue-01.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `greetingFor` output stays unchanged. |
| 02 | `src/seeded/issue-02.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `slugify` output stays unchanged. |
| 03 | `src/seeded/issue-03.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `countWords` output stays unchanged. |
| 04 | `src/seeded/issue-04.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `truncate` output stays unchanged. |
| 05 | `src/seeded/issue-05.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `titleCase` output stays unchanged. |
| 06 | `src/seeded/issue-06.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `normalizeEmail` output stays unchanged. |
| 07 | `src/seeded/issue-07.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `readingTime` output stays unchanged. |
| 08 | `src/seeded/issue-08.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `formatBytes` output stays unchanged. |
| 09 | `src/seeded/issue-09.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `summarizeTasks` output stays unchanged. |
| 10 | `src/seeded/issue-10.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `parseSemver` output stays unchanged. |
| 11 | `src/seeded/issue-11.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `capitalizeWords` output stays unchanged. |
| 12 | `src/seeded/issue-12.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `formatDuration` output stays unchanged. |

A fix is acceptable only when the targeted Sonar issue is absent, no new Sonar issue appears, and the application tests pass.
