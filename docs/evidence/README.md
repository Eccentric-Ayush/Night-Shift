# Night Shift — Execution Evidence

All exported JSONL logs are sanitized projections of
original runtime events. Raw runtime stores remain local.

| Evidence | Description |
|---|---|
| [Execution report](execution-report.md) | Six-hour execution statistics |
| [Six-hour log](six-hour-run.jsonl) | 521 timestamped events |
| [Selector approval](omega-selector-approved.jsonl) | Omega approves a safe candidate |
| [Selector rejection](omega-selector-rejected.jsonl) | Omega rejects an unsafe candidate |
| [Live fixer](omega-fixer-live.jsonl) | Successful supervised remediation |
| [Generated patch](omega-generated-fix.patch) | Actual AI-generated code correction |
| [Before restart](before-restart.jsonl) | Scheduler state before interruption |
| [After restart](after-restart.jsonl) | Persistent duplicate avoidance |
| [Combined timeout](combined-integration-timeout.jsonl) | Retry limits and failure handling |

## Evidence Scope

The six-hour execution predates the latest Omega integration.

The selector and supervised fixer were independently
demonstrated using real model execution.

The combined integration test encountered model timeouts
and did not retain an autonomous commit.

Restart testing demonstrates persistent issue dispositions,
not recovery of interrupted in-flight AI sessions.
