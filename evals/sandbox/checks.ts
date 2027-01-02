// Contrôles attendus par un scénario, lancés par le harness après l'agent.
//
// Ce n'est pas une frontière de sécurité : un contrôle exécute du code que
// l'agent a pu écrire, avec les droits du compte et sans la surveillance qui
// s'appliquait à l'agent. Une commande introuvable donne un code d'erreur, comme
// un vrai échec : les outils nécessaires doivent être installés.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type {
  CheckOutcome,
  CheckRun,
  Collection,
  ExpectedCheck,
} from "../types.js";
import type { GitEnvironment } from "./git.js";
import { assertTimeout, IS_WINDOWS, stopTree } from "./processes.js";

export interface CheckOptions {
  workDir: string;
  env: GitEnvironment;
  // Faux si `workDir` a disparu ou a été remplacé.
  isIntact: () => Promise<boolean>;
  // Pour chaque contrôle.
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

// Un par un, dans l'ordre. Dès que le dépôt est douteux ou qu'un processus a pu
// survivre, les contrôles restants sont `skipped` : leur résultat serait faussé.
export async function runChecks(
  checks: readonly ExpectedCheck[],
  { workDir, env, isIntact, timeoutMs = DEFAULT_TIMEOUT_MS }: CheckOptions,
): Promise<Collection<CheckRun>> {
  assertTimeout(timeoutMs);
  const checkEnv = await checkEnvironment(workDir, env);
  let reliable = checkEnv !== undefined;
  const entries: CheckRun[] = [];
  for (const { id, command } of checks) {
    let outcome: CheckOutcome = { status: "not-started", reason: "skipped" };
    reliable = reliable && (await isIntact());
    if (reliable && checkEnv) {
      const run = await runCheck(command, workDir, checkEnv, timeoutMs);
      outcome = run.outcome;
      reliable = run.stopped;
    }
    entries.push({ checkId: id, command, outcome });
  }
  return { status: "complete", entries };
}

// Le dossier de npm est créé après l'agent, qui n'a donc pas pu le préparer.
async function checkEnvironment(
  workDir: string,
  env: GitEnvironment,
): Promise<GitEnvironment | undefined> {
  let npmDir: string;
  try {
    npmDir = await mkdtemp(join(workDir, "..", "npm-"));
  } catch {
    return undefined;
  }
  return {
    ...env,
    // Sinon, Windows lancerait un `npm.cmd` déposé dans le dépôt.
    NoDefaultCurrentDirectoryInExePath: "1",
    // Fichiers absents : la configuration personnelle peut contenir un jeton.
    npm_config_userconfig: join(npmDir, "userconfig"),
    npm_config_globalconfig: join(npmDir, "globalconfig"),
    npm_config_cache: join(npmDir, "cache"),
    npm_config_update_notifier: "false",
  };
}

interface Run {
  outcome: CheckOutcome;
  // Faux si l'arrêt des processus n'a pas pu être confirmé.
  stopped: boolean;
}

function runCheck(
  command: string,
  cwd: string,
  env: GitEnvironment,
  timeoutMs: number,
): Promise<Run> {
  return new Promise((resolve) => {
    const failed: Run = {
      outcome: { status: "not-started", reason: "spawn-error" },
      stopped: true,
    };
    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        env,
        // Sous Windows, npm est un script : il ne démarre pas sans shell.
        shell: true,
        // Ailleurs, crée un groupe de processus, pour l'arrêter en entier.
        detached: !IS_WINDOWS,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      resolve(failed);
      return;
    }

    let late = false;
    const timer = setTimeout(async () => {
      late = true;
      const stopped = await stopTree(child);
      // Un processus impossible à arrêter ne doit pas retenir le harness.
      child.unref();
      resolve({
        outcome: { status: "interrupted", reason: "timeout" },
        stopped,
      });
    }, timeoutMs);

    child.on("error", () => {
      if (child.pid !== undefined) return;
      clearTimeout(timer);
      resolve(failed);
    });
    child.on("exit", (exitCode) => {
      if (late) return;
      clearTimeout(timer);
      resolve({
        outcome:
          exitCode === null
            ? { status: "interrupted", reason: "signal" }
            : { status: "exited", exitCode },
        stopped: true,
      });
    });
  });
}
