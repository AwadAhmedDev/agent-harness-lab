// Arrêt des processus lancés par le harness, avec leurs descendants.

import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export const IS_WINDOWS = process.platform === "win32";

// Au-delà, Node.js appliquerait un délai de 1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647;
// Large : sur une machine chargée, `taskkill` prend plusieurs secondes.
const STOP_TIMEOUT_MS = 20_000;

export function assertTimeout(timeoutMs: number): void {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new RangeError(
      `timeoutMs doit être un entier de 1 à ${MAX_TIMEOUT_MS}.`,
    );
  }
}

// Vrai si le système confirme l'arrêt de `child` et de ses descendants. Un
// processus qui s'est détaché de l'arbre ou du groupe reste invisible.
export async function stopTree(child: ChildProcess): Promise<boolean> {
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

// À appeler après la fin normale du programme `pid`. Hors de Windows, arrête les
// descendants restés dans son groupe. Sous Windows, l'arbre n'est plus connu :
// seuls les descendants ordinaires d'un programme Node.js s'arrêtent avec lui.
export async function stopLeftovers(pid: number): Promise<boolean> {
  if (IS_WINDOWS) return true;
  try {
    await killGroup(pid);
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
