# Seeded SonarQube issues

The baseline branch is expected to contain exactly twelve low-severity maintainability findings from various default SonarJS rules. Each seed is in a separate module.

The issue keys are intentionally not predicted here. After the first CI analysis, record the observed keys against these entries so later runs can target a stable issue.

| Seed | Module | Expected rule | Defect description | Acceptance condition |
| --- | --- | --- | --- | --- |
| 01 | `src/seeded/issue-01.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `greetingFor` output stays unchanged. |
| 02 | `src/seeded/issue-02.js` | `javascript:S128` | First case falls through into an identical duplicate case without break | Add break; the duplicate case performs the same work, so behavior is unchanged. |
| 03 | `src/seeded/issue-03.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `countWords` output stays unchanged. |
| 04 | `src/seeded/issue-04.js` | `javascript:S128` | Switch case falls through to next case without break | Add break; `truncate` output stays unchanged. |
| 05 | `src/seeded/issue-05.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `titleCase` output stays unchanged. |
| 06 | `src/seeded/issue-06.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `normalizeEmail` output stays unchanged. |
| 07 | `src/seeded/issue-07.js` | `javascript:S1219` | Labeled statement directly inside switch body | Remove label from switch; `readingTime` output stays unchanged. |
| 08 | `src/seeded/issue-08.js` | `javascript:S128` | Switch cases fall through to next case without break | Add break; `formatBytes` output stays unchanged. |
| 09 | `src/seeded/issue-09.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `summarizeTasks` output stays unchanged. |
| 10 | `src/seeded/issue-10.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `parseSemver` output stays unchanged. |
| 11 | `src/seeded/issue-11.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `capitalizeWords` output stays unchanged. |
| 12 | `src/seeded/issue-12.js` | `javascript:S3516` | Function with several returns all returning same value | Remove redundant returns; `formatDuration` output stays unchanged. |

A fix is acceptable only when the targeted Sonar issue is absent, no new Sonar issue appears, and the application tests pass.

## Expected minimal fixes (audited)

Each entry lists the rule, the minimal fix, and whether the obvious fix keeps all tests in `test/app.test.js` passing with behavior unchanged. Seeds 02-12 were audited against the original seeded behavior.

- `issue-01.js` — `javascript:S128`: add `break;` after `prefix = "Hello";` in the `"Ada"` case. Obvious fix: safe; `greetingFor` output unchanged. (Already applied on the current branch.)
- `issue-02.js` — `javascript:S128`: the original fall-through chain changed the result depending on where execution entered, so adding any single break changed `slugify` output and broke its test (breaking after the comma case skips the slash replacement and final sanitization; the slash-only break skips sanitization for comma inputs). The seed was rewritten: each comma case now performs the full slug pipeline and falls through into an identical duplicate case, and the default case sanitizes without comma removal (the slash step is subsumed by the non-alphanumeric collapse). Add `break;` after each fall-through case; each is behavior-neutral. Obvious fix: safe after the rewrite; `slugify` output unchanged.
- `issue-03.js` — `javascript:S128`: two fall-throughs; add `break;` after `count = 0;` in the `trimmed === ""` case and after `count = trimmed.split(/\s+/).length;` in the `trimmed.length > 0` case (the default case recomputes the identical value). Obvious fix: safe; `countWords` output unchanged.
- `issue-04.js` — `javascript:S128`: two fall-throughs; add `break;` after `result = text;` in the `text.length <= limit` case and after the truncation assignment in the `text.length > limit` case (the default case recomputes the identical value). Obvious fix: safe; `truncate` output unchanged.
- `issue-05.js` — `javascript:S1219`: remove the `processWords:` label before the switch; no statement targets it, so removal is inert. Obvious fix: safe; `titleCase` output unchanged.
- `issue-06.js` — `javascript:S1219`: remove the `trimAndLower:` label before the switch; never targeted. Obvious fix: safe; `normalizeEmail` output unchanged.
- `issue-07.js` — `javascript:S1219`: remove the `calcTime:` label before the switch; never targeted. Obvious fix: safe; `readingTime` output unchanged.
- `issue-08.js` — `javascript:S128` (the table originally listed `javascript:S1219`, but the seed contains no label; the defect present is case fall-through): the `if (kilobytes >= 0) category = "valid";` guard means every non-negative input lands on `"valid"`, the fall-through chain always ends at the `"small"` case, and `"small"` computes the same KiB string as `"valid"`, so the fall-through is value-neutral. Add `break;` after the `"valid"` case: behavior-neutral for every input. Clearing the second fall-through also needs a `break` after `"large"`; that case is unreachable for non-negative input, so it only changes output for nonsensical negative-byte inputs. Obvious fix: safe; `formatBytes` output unchanged.
- `issue-09.js` — `javascript:S3516`: all returns yield the same precomputed `result`; collapse to a single `return result;`. Obvious fix: safe; `summarizeTasks` output unchanged.
- `issue-10.js` — `javascript:S3516`: all returns yield the same precomputed `result`; collapse to a single `return result;`. Obvious fix: safe; `parseSemver` output unchanged.
- `issue-11.js` — `javascript:S3516`: all returns yield the same precomputed `result`; collapse to a single `return result;`. Obvious fix: safe; `capitalizeWords` output unchanged.
- `issue-12.js` — `javascript:S3516`: all returns yield the same precomputed `result`; collapse to a single `return result;`. Obvious fix: safe; `formatDuration` output unchanged.
