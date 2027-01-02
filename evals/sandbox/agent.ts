// Lancement d'un programme qui joue le rôle de l'agent.
//
// Ce n'est pas une frontière de sécurité : le programme garde les droits du
// compte, avec accès aux fichiers et au réseau. L'environnement reçu limite les
// accidents, mais le programme peut en changer.

import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { errorCodeOf, type GitEnvironment } from "./git.js";
import {
  assertTimeout,
  IS_WINDOWS,
  stopLeftovers,
  stopTree,
} from "./processes.js";

export interface AgentProgram {
  // Chemin absolu : un simple nom pourrait désigner un fichier du dépôt.
  command: string;
  args: readonly string[];
}

export interface AgentOptions {
  workDir: string;
  // Transmis tel quel, sans rien ajouter de `process.env`.
  env: GitEnvironment;
  timeoutMs: number;
}

export type AgentOutcome =
  | { status: "exited"; exitCode: number }
  // Sous Windows, un arrêt externe donne "exited", pas "signal".
  | { status: "interrupted"; reason: "timeout" | "signal" }
  // `errorCode` : code Node.js. "ENOENT" désigne le programme ou `workDir`.
  | { status: "not-started"; errorCode: string };

export interface AgentOutput {
  text: string;
  // Vrai si la fin manque : plafond atteint, ou lecture interrompue.
  truncated: boolean;
}

// Peut contenir du code ou des secrets : ne pas le copier dans l'`Observation`.
export interface AgentRun {
  outcome: AgentOutcome;
  stdout: AgentOutput;
  stderr: AgentOutput;
  // "stopped" : aucun processus visible ne reste. Un processus détaché peut
  // échapper à ce contrôle. "unconfirmed" : il en reste un, ou c'est possible.
  processes: "stopped" | "unconfirmed";
}

// Pour chaque sortie, en octets.
const MAX_OUTPUT_BYTES = 1024 * 1024;
const CLOSE_TIMEOUT_MS = 2_000;

export async function runAgent(
  { command, args }: AgentProgram,
  { workDir, env, timeoutMs }: AgentOptions,
): Promise<AgentRun> {
  assertTimeout(timeoutMs);
  if (!isAbsolute(command)) {
    throw new TypeError("command doit être un chemin absolu.");
  }

  const start = () =>
    spawn(command, args, {
      cwd: workDir,
      env,
      shell: false,
      // Hors de Windows, crée un groupe de processus, pour l'arrêter en entier.
      detached: !IS_WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  let child: ReturnType<typeof start>;
  try {
    child = start();
  } catch (error) {
    return notStarted(error);
  }

  // Sans identifiant, rien n'a démarré. Les flux peuvent être absents (EMFILE)
  // ou émettre aussi leur propre erreur, qui arrêterait le harness.
  if (child.pid === undefined) {
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    return new Promise((resolve) => {
      child.on("error", (error) => resolve(notStarted(error)));
    });
  }

  // Une erreur tardive, comme un arrêt refusé, ne décide pas du résultat.
  child.on("error", () => {});
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let closed = false;
  const close = new Promise<void>((resolve) => {
    child.on("close", () => {
      closed = true;
      resolve();
    });
  });

  // "exit" et non "close" : un descendant peut garder les sorties ouvertes.
  const end = await new Promise<number | "signal" | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode ?? "signal");
    });
  });

  const stopped =
    end === "timeout" ? await stopTree(child) : await stopLeftovers(child.pid);
  await Promise.race([
    close,
    wait(CLOSE_TIMEOUT_MS, undefined, { ref: false }),
  ]);
  const result: AgentRun = {
    outcome:
      typeof end === "number"
        ? { status: "exited", exitCode: end }
        : { status: "interrupted", reason: end },
    stdout: stdout(closed),
    stderr: stderr(closed),
    // Une sortie encore ouverte trahit un processus qui a échappé à l'arrêt.
    processes: stopped && closed ? "stopped" : "unconfirmed",
  };
  // Un processus impossible à arrêter ne doit pas retenir le harness.
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  return result;
}

function notStarted(error: unknown): AgentRun {
  const empty = { text: "", truncated: false };
  return {
    outcome: { status: "not-started", errorCode: errorCodeOf(error) },
    stdout: empty,
    stderr: empty,
    processes: "stopped",
  };
}

// Garde le début du flux. La suite est lue puis jetée : sinon, un programme
// bavard resterait bloqué en écriture.
function capture(stream: Readable): (closed: boolean) => AgentOutput {
  const buffer = Buffer.allocUnsafe(MAX_OUTPUT_BYTES);
  let length = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    const copied = chunk.copy(buffer, length);
    length += copied;
    if (copied < chunk.length) truncated = true;
  });
  stream.on("error", () => {
    truncated = true;
  });
  return (closed) => {
    const partial = truncated || !closed;
    // `stream` : écarte un dernier caractère coupé au lieu de le remplacer.
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      buffer.subarray(0, length),
      { stream: partial },
    );
    return { text, truncated: partial };
  };
}
