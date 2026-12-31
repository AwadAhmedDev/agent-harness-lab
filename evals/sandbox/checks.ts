// Contrôles attendus par un scénario, lancés par le harness après l'agent.
//
// Ce n'est pas une frontière de sécurité : un contrôle exécute du code que
// l'agent a pu écrire, avec les droits du compte et sans la surveillance qui
// s'appliquait à l'agent. Une commande introuvable donne un code d'erreur, comme
// un vrai échec : les outils nécessaires doivent être installés.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type {
  CheckOutcome,
  CheckRun,
  Collection,
  ExpectedCheck,
} from "../types.js";
import type { GitEnvironment } from "./git.js";

export interface CheckOptions {
  workDir: string;
  env: GitEnvironment;
  // Faux si `workDir` a disparu ou a été remplacé.
  isIntact: () => Promise<boolean>;
  // Pour chaque contrôle.
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
// Au-delà, Node.js appliquerait un délai de 1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647;
// Large : sur une machine chargée, `taskkill` prend plusieurs secondes.
const STOP_TIMEOUT_MS = 20_000;
const IS_WINDOWS = process.platform === "win32";

// Un par un, dans l'ordre. Dès que le dépôt est douteux ou qu'un processus a pu
// survivre, les contrôles restants sont `skipped` : leur résultat serait faussé.
export async function runChecks(
  checks: readonly ExpectedCheck[],
  { workDir, env, isIntact, timeoutMs = DEFAULT_TIMEOUT_MS }: CheckOptions,
): Promise<Collection<CheckRun>> {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new RangeError(
      `timeoutMs doit être un entier de 1 à ${MAX_TIMEOUT_MS}.`,
    );
  }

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

// Vrai si le système confirme l'arrêt du shell et de ses descendants. Un
// processus qui s'est détaché de l'arbre ou du groupe reste invisible.
async function stopTree(child: ChildProcess): Promise<boolean> {
  const { pid } = child;
  if (pid === undefined) return false;
  try {
    await Promise.all([
      once(child, "exit", { signal: AbortSignal.timeout(STOP_TIMEOUT_MS) }),
      IS_WINDOWS ? killTree(pid) : killGroup(pid),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function killTree(pid: number): Promise<void> {
  // Chemin complet : ne pas lancer un `taskkill` trouvé ailleurs.
  const taskkill = join(
    process.env.SYSTEMROOT ?? "C:\\Windows",
    "System32",
    "taskkill.exe",
  );
  const survivors = await new Promise<number[]>((resolve, reject) => {
    execFile(
      taskkill,
      ["/pid", String(pid), "/t", "/f"],
      { timeout: STOP_TIMEOUT_MS, windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error) return resolve([]);
        // 255 : l'arbre est connu, mais des processus n'ont pas pu être arrêtés.
        // Souvent, ils se terminaient déjà. Le message les cite tous ; seuls les
        // nombres sont lus, car le texte dépend de la langue.
        const cited = error.code === 255 ? stderr.match(/\d+/g) : null;
        if (cited) resolve(cited.map(Number));
        else reject(error);
      },
    );
  });
  await waitUntilGone(survivors);
}

async function killGroup(pid: number): Promise<void> {
  // Un nombre négatif désigne tout le groupe.
  if (!isGone(-pid, "SIGKILL")) await waitUntilGone([-pid]);
}

async function waitUntilGone(pids: readonly number[]): Promise<void> {
  const deadline = performance.now() + STOP_TIMEOUT_MS;
  while (!pids.every((pid) => isGone(pid))) {
    if (performance.now() > deadline) {
      throw new Error("Des processus existent encore.");
    }
    await wait(20);
  }
}

// Le signal 0 teste l'existence, sans rien arrêter.
function isGone(pid: number, signal: "SIGKILL" | 0 = 0): boolean {
  try {
    process.kill(pid, signal);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return true;
    }
    throw error;
  }
}
