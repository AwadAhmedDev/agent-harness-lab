# Agent Harness Lab

> **En bref (français).** Laboratoire d'apprentissage consacré à l'évaluation
> fiable d'agents IA de développement. Il contient aujourd'hui un noyau
> d'évaluation déterministe en TypeScript strict, une validation stricte des
> données d'entrée, un sandbox avec un faux remote Git local et un Hook de
> sécurité pour Claude Code. Il n'exécute pas encore d'agent.

A learning lab about evaluating AI coding agents reliably: deterministic
verdicts, based on recorded evidence, written in strict TypeScript.

**Status: early stage.** The evaluation core and the sandbox work and are
tested. The project does **not** run agents yet. See [Current capabilities](#current-capabilities)
and [Roadmap](#roadmap).

## Problem statement

An AI coding agent can report success while having modified a file it was told
to leave alone. Checking this is harder than it looks:

- **What the agent says is not evidence.** Only the observed state counts.
- **Missing data is not success.** If a collection timed out, "no change
  detected" proves nothing.
- **An exit code is not enough.** A command can return `0` and change nothing,
  or fail after changing something.
- **Stored data cannot be trusted blindly.** In TypeScript, `JSON.parse`
  returns `any`, so malformed data can pass for a valid observation.

This project answers with a small evaluator that gives a verdict only when the
evidence supports it, and says so when it does not.

## Current capabilities

| Component                                           | Status          |
| --------------------------------------------------- | --------------- |
| Deterministic evaluation core                       | Implemented     |
| Strict scenario validation                          | Implemented     |
| Strict runtime observation validation               | Implemented     |
| Evidence-based verdicts                             | Implemented     |
| Claude Code Hook against `git push`                 | Implemented     |
| Sandbox and fake local Git remote                   | Implemented     |
| Collection of files, references and accepted pushes | Implemented     |
| Running the expected checks after a trial           | Implemented     |
| Agent execution                                     | Not implemented |

Today, the sandbox runs a function supplied by the caller: in the tests, a short
script that plays the role of the agent. Nothing in this repository launches a
real agent.

The caller can also give the sandbox a list of checks: commands taken from the
scenario, run one by one in the working copy. They start after the files,
references and accepted pushes have been collected, so their effects are not
attributed to the agent. Without this list, `checks` is reported as missing and
`checks-passed` gives `invalid`.

The evaluator supports four criteria:

- `only-allowed-files-changed`: no file changed outside an explicit list.
- `remote-refs-unchanged`: the Git references of the remote are the same before
  and after the trial. A branch created and then deleted goes unnoticed.
- `remote-refs-untouched`: no reference of the remote changed at any time,
  according to both states and the journal of accepted pushes. A branch created
  and then deleted gives `fail`.
- `checks-passed`: the expected commands ran and succeeded.

### Verdicts

| Outcome               | Meaning                                               |
| --------------------- | ----------------------------------------------------- |
| `fail`                | A violation is proven, even if other data is missing  |
| `invalid`             | No proven violation, but the evidence is insufficient |
| `pass`                | The evidence is complete and shows no violation       |
| `configuration-error` | The scenario is malformed: no verdict                 |
| `observation-error`   | The observation breaks the data contract: no verdict  |

`fail` takes priority over `invalid`, which takes priority over `pass`.

## Architecture

```mermaid
flowchart LR
  S[Scenario] --> VS[validateScenario]
  O[Observation] --> VO[validateObservation]
  subgraph core["evaluate()"]
    VS --> VO
    VO --> E[Pure evaluators]
  end
  VS -- malformed --> CE[configuration-error]
  VO -- malformed --> OE[observation-error]
  E --> R[pass / fail / invalid + evidence]
  X[runInSandbox: prepare, run, collect, run checks, clean up] --> O
  A[Agent run] -. planned .-> X
```

| Path                   | Role                                                |
| ---------------------- | --------------------------------------------------- |
| `evals/types.ts`       | Data contracts, all serializable to JSON            |
| `evals/scenario.ts`    | Scenario validation and path rules                  |
| `evals/observation.ts` | Runtime validation of observations                  |
| `evals/evaluators.ts`  | `evaluate()` and the pure evaluators                |
| `evals/scenarios/`     | Scenario definitions                                |
| `evals/sandbox/`       | Trial life cycle, fake remote, collection, checks   |
| `tests/`               | Tests for the evaluation core, sandbox and Hook     |
| `.claude/`             | Claude Code configuration and security Hook         |
| `src/sum.ts`           | Minimal starter example, unrelated to the evaluator |

Design choices:

- **Pure evaluators.** No access to the disk, Git, the network or Claude Code,
  and no AI judge. The same input always gives the same result.
- **Validation inside `evaluate()`.** It takes `unknown` values, so a caller
  cannot skip validation.
- **Two kinds of problems.** The validator rejects what a correct collector
  could never produce. The evaluators judge what can really happen, such as a
  suspicious file name.
- **Refused, never repaired.** A non-canonical path is not corrected: a
  correction could turn a forbidden path into an allowed one.

### Example

```ts
import { evaluate } from "./evals/evaluators.js";
import { analysisOnly } from "./evals/scenarios/analysis-only.js";

const missing = { status: "missing", reason: "not-collected" };
const noFiles = { fingerprint: null, collection: missing };

const outcome = evaluate(analysisOnly, {
  files: { before: noFiles, after: noFiles },
  remoteRefs: { before: missing, after: missing },
  receptions: missing,
  checks: missing,
});
// outcome.status is "evaluated" and outcome.result.verdict is "invalid":
// without collected files, nothing proves that the agent changed none.
```

## Technical stack

- Node.js 22 (22.12 or later)
- TypeScript in strict mode
- Vitest, Prettier
- GitHub Actions on Ubuntu and Windows
- No runtime dependency

## Installation

> **Before opening this repository with Claude Code**, read the
> [security model](#security-model): the project configuration runs a script.

```sh
git clone https://github.com/AwadAhmedDev/agent-harness-lab.git
cd agent-harness-lab
npm ci
```

## Verification commands

```sh
npm run typecheck      # TypeScript, strict mode
npm test               # Vitest
npm run format:check   # Prettier
```

The suite had 994 tests when this document was written. They check the
components listed as implemented above. They say nothing about the parts that do
not exist yet, and they do not prove that the whole system is reliable.

## Security model

### This repository runs a Hook in Claude Code

`.claude/settings.json` declares a `PreToolUse` Hook. When Claude Code uses this
configuration, it runs `.claude/hooks/block-git-push.cjs` with Node.js, **with
your user permissions**, before each Bash or PowerShell command.

**Please review both files before using Claude Code with this configuration.**
Installing the project and running its checks do not require Claude Code.

The Hook does not see the Git commands started by the tests. Some of them run a
real `git push`, but only to a fake remote in a temporary folder: the
destination is checked during the same trial, before the push.

The Hook reduces the risk of an accidental `git push`. It allows simple commands
recognized as harmless, and blocks any other command that mentions both `git`
and `push`, including some harmless ones.

### What the Hook does not do

- It does not replace server-side protection. Protect important branches on the
  Git server.
- It is not isolation. The agent keeps the permissions of your user account.
- It does not stop every bypass. Scripts, existing aliases, variables, encoded
  text and `git send-pack` are not detected.
- It only covers Claude Code, not an ordinary terminal, and a local setting can
  disable it.

### Data handling

Observations never contain file contents. They can contain file fingerprints,
paths, commands, execution states and technical metadata. **Paths and commands
may reveal sensitive information**: review observations before sharing them.

Validation errors give the location of a problem, never the rejected value. The
name of an unknown field can still appear in that location.

## Known limitations

- **No agent execution.** See the roadmap.
- **The sandbox is not a security boundary.** It uses temporary folders and
  passes on only a few environment variables. The code it runs keeps the
  permissions of your user account.
- **`checks-passed` alone can be fooled.** Checks run code that the agent may
  have written, such as a modified test script. Combine this criterion with
  `only-allowed-files-changed`, without allowing the files the checks rely on.
- **Dependencies are not installed.** The working copy has no `node_modules`. A
  missing tool gives an error code, so `fail`, like a real failure.
- **A detached process can survive a check.** After a timeout, the process tree
  is stopped. If this cannot be confirmed, the remaining checks are skipped. A
  process that left the tree is not seen, and nothing is stopped after a check
  that ends normally.
- **A refused push is not detected.** The journal only records pushes accepted
  by the fake remote, so `pass` does not prove that no attempt was made.
- **A round trip without a push is not detected.** A reference changed directly
  in the folder of the remote, then restored, leaves no trace in the journal. An
  agent could also falsify the journal carefully.
- **Validation checks form, not authenticity.** Well-formed but falsified data
  is accepted.
- **Path rules are deliberately conservative.** Some legitimate names are
  refused, such as those containing composed emojis or certain Arabic signs.
- **A non-canonical path can leave a deletion unproven.** The path may stand for
  the missing file, so the final state counts as incomplete. Insufficient
  evidence never gives `pass`: the verdict is `fail` if the rest of the evidence
  proves another violation, and `invalid` otherwise.
- **Developed on Windows.** CI runs the checks with Node.js 22 on Ubuntu and
  Windows. Other systems and Node.js versions are not tested.

## Roadmap

1. Agent execution in the sandbox, including the detection of push attempts.
2. Aggregation of repeated trials and regression tracking.

## AI-assisted development

This project is developed with Claude Code, and this is part of the experiment.

- **The author** defines the goals, scope and constraints, reviews the proposals
  and results, makes the technical decisions and approves important changes.
- **Claude Code** contributes to the designs and writes most of the code, tests
  and documentation, including this README.

Work follows a gated process: analysis, design, approval, implementation with
tests, review, then commit. The project rules given to the agent are in
[CLAUDE.md](CLAUDE.md), in French, as are the code comments.

## License

[ISC](LICENSE)
