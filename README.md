# Night Shift

Autonomous, safety-first code quality remediation using
SonarQube Cloud, Omega, Tirion and GitHub.

Night Shift identifies eligible maintainability issues,
reviews their safety, delegates remediation to an AI coding
agent, validates changes in isolated Git worktrees, and
proposes pull requests for human review.

## Architecture

```mermaid
flowchart TD
    A[SonarQube Cloud] --> B[Deterministic Issue Filtering]
    B --> C[Omega Selector]
    C --> D{Safety Approved?}
    D -->|No| E[Skip Issue]
    D -->|Yes| F[Durable Handoff]
    F --> G[Omega Subagent Supervisor]
    G --> H[Tirion Coding Agent]
    H --> I[Isolated Git Worktree]
    I --> J{Validation Passed?}
    J -->|No| K[Bounded Retry or Reject]
    J -->|Yes| L[Retain Commit]
    L --> M[GitHub Pull Request]
    M --> N[SonarQube Quality Gate]
    N --> O[Human Review]
```

## Features

- Automated SonarQube issue discovery and ranking.
- Omega-powered safety review.
- Durable handoff manifests and timestamped event ledgers.
- Tirion execution through the Omega subagent supervisor.
- Isolated Git worktrees for code modifications.
- Automated validation before retaining fixes.
- Bounded retries and model fallback.
- GitHub pull request creation and quality gate verification.
- Persistent issue dispositions to prevent duplicate work.
- No automatic merging of generated pull requests.

## Technology Stack

| Technology | Responsibility |
|---|---|
| Node.js | Scheduler and orchestration |
| Omega | Safety review and subagent supervision |
| Tirion | AI-powered code remediation |
| SonarQube Cloud | Issue discovery and quality gates |
| Git | Isolated worktrees and version control |
| GitHub | Pull requests and human review |
| JSON/JSONL | Durable state and execution evidence |

## Prerequisites

- Node.js 20 or newer
- Git
- Configured Tirion CLI
- Configured Omega CLI
- GitHub repository access
- SonarQube Cloud project access
- NVIDIA API credentials for the selector

## Getting Started

```bash
git clone https://github.com/Eccentric-Ayush/Night-Shift.git
cd Night-Shift
npm test
```

Configure executable paths:

```bash
export NS_TIRION_BIN="$(command -v tirion)"
export NS_OMEGA_BIN="$(command -v omega)"
```

Enter credentials without displaying them:

```bash
read -rsp "GitHub Token: " GITHUB_TOKEN
export GITHUB_TOKEN
echo

read -rsp "Sonar Token: " SONAR_TOKEN
export SONAR_TOKEN
echo

read -rsp "NVIDIA API Key: " NVIDIA_API_KEY
export NVIDIA_API_KEY
echo
```

Never commit credentials to the repository.

## Running Night Shift

Start the autonomous scheduler:

```bash
npm run night-run
```

On Linux, prevent automatic sleep during an unattended run:

```bash
systemd-inhibit --what=sleep:idle \
  --why="Night Shift autonomous execution" \
  node scripts/night-run.js
```

Stop gracefully using Ctrl+C.

Runtime evidence is stored under runs/.

## Configuration

| Variable | Purpose |
|---|---|
| GITHUB_TOKEN | GitHub authentication |
| SONAR_TOKEN | SonarQube authentication |
| NVIDIA_API_KEY | Omega selector authentication |
| NS_TIRION_BIN | Tirion executable path |
| NS_OMEGA_BIN | Omega executable path |
| NS_SELECTOR_BACKEND | Omega selector provider |
| NS_SELECTOR_MODEL | Omega selector model |
| NS_TIRION_MODEL | Primary remediation model |
| NS_TIRION_PROFILE | Tirion provider profile |
| NS_TIRION_TIMEOUT | Per-attempt timeout in seconds |
| NS_TIRION_FALLBACK_MODELS | Alternative models |

## Project Structure

```text
Night-Shift/
├── .omega/agents/       Agent specifications
├── scripts/             Execution entry points
├── src/                 Pipeline implementation
│   ├── scheduler.js     Issue orchestration
│   ├── selector.js      Omega safety review
│   ├── omega.js         Omega execution adapter
│   ├── fixer.js         Remediation and validation
│   ├── ledger.js        Durable execution state
│   ├── publisher.js     GitHub publishing
│   └── seeded/          Demonstration issue inventory
├── test/                Automated tests
├── docs/evidence/       Execution evidence
└── omega.workflow.json  Declarative workflow description
```

## Testing

Run the standard regression suite:

```bash
npm test
```

Run the opt-in live integration test:

```bash
NS_LIVE_TEST=1 node --test test/omega-live.test.js
```

The live test requires configured AI providers and may
consume API credits. It uses a temporary repository and
does not publish pull requests.

## Execution Evidence

The earlier autonomous scheduler completed a continuous
six-hour run.

| Metric | Result |
|---|---:|
| Execution duration | 6h 02m 35s |
| Recorded events | 521 |
| Heartbeats | 66 |
| Fix attempts | 6 |
| Retained fixes | 5 |
| Verified pull requests | 5 |

- [Execution report](docs/evidence/execution-report.md)
- [Timestamped execution log](docs/evidence/six-hour-run.jsonl)

### Verified Pull Requests

- [PR #24](https://github.com/Eccentric-Ayush/Night-Shift/pull/24)
- [PR #25](https://github.com/Eccentric-Ayush/Night-Shift/pull/25)
- [PR #26](https://github.com/Eccentric-Ayush/Night-Shift/pull/26)
- [PR #27](https://github.com/Eccentric-Ayush/Night-Shift/pull/27)
- [PR #28](https://github.com/Eccentric-Ayush/Night-Shift/pull/28)

## SonarQube Cloud

[View Night Shift quality dashboard](https://sonarcloud.io/dashboard?id=Eccentric-Ayush_Night-Shift2)

## Safety and Recovery

Night Shift proposes changes rather than automatically
merging them. Quality gate success does not replace human
review of semantic correctness.

Persistent issue dispositions help prevent duplicate work
after scheduler restarts.

The earlier six-hour execution predates the latest Omega
integration. Omega selector decisions and supervised Tirion
remediation have been independently demonstrated.

The combined integration test encountered provider timeouts
and correctly rejected the incomplete remediation after
two attempts.

Recovery of interrupted in-flight AI sessions has not
been fully verified.

The workflow JSON describes the architecture; the Node.js
scheduler is the executable orchestrator.

## Demonstration Workload

The repository includes deliberately seeded JavaScript
maintainability issues for controlled remediation testing.

See [Seeded SonarQube Issues](docs/seeded-sonar-issues.md).

## Team

- Ayush Kumar Singh
- Ananya Kushwaha
- Pankaj Tiwari

Built for the Night Shift Hackathon.

## AI Tools Used

- **Tirion:** Code development, debugging, test generation,
  and automated code remediation.
- **Omega:** Agent-based safety review and supervised
  delegation to Tirion.
- **Claude:** Architecture planning, implementation
  guidance, and technical problem-solving.
- **ChatGPT:** Debugging assistance, integration guidance,
  regression testing, documentation, and demo video production.

All generated changes were subject to developer review.
Automated remediation pull requests are not automatically merged.
