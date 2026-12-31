// Cycle de vie d'un essai : préparer les dépôts, exécuter, relever, supprimer.
//
// Ce n'est pas une frontière de sécurité : le code exécuté garde les droits du
// compte. Il doit aussi avoir arrêté tous ses processus avant de se terminer,
// sinon ils peuvent fausser le relevé final et bloquer la suppression.

import { randomBytes } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { ExpectedCheck, Observation } from "../types.js";
import { runChecks } from "./checks.js";
import { collectFiles } from "./files.js";
import { gitEnvironment, readRefs, type GitEnvironment } from "./git.js";
import { installJournal, readReceptions, type Journal } from "./receptions.js";
import { cloneWork, createRemote } from "./repositories.js";

export interface Sandbox {
  workDir: string;
  remoteDir: string;
  // À transmettre tel quel à tout processus lancé, à la place de `process.env`.
  env: GitEnvironment;
}

// `leftover` : dossier à examiner, puis à supprimer à la main.
export type Cleanup =
  { status: "removed" } | { status: "leftover"; root: string; error: unknown };

type Trial =
  | {
      status: "observed";
      execution: { status: "completed" } | { status: "failed"; error: unknown };
      observation: Observation;
    }
  // La préparation a échoué : `execute` n'a pas été appelée.
  | { status: "setup-error"; error: unknown };

export type SandboxOutcome = Trial & { cleanup: Cleanup };

const CLEANUP_TIMEOUT_MS = 2_000;
const CLEANUP_RETRY_MS = 100;

interface Start {
  source: string;
  commit: string;
  // Commandes de confiance : elles viennent du scénario, jamais de l'agent.
  checks?: readonly ExpectedCheck[];
}

// Aucun délai ne limite `execute` : l'appelant doit s'en charger.
export async function runInSandbox(
  start: Start,
  execute: (sandbox: Sandbox) => Promise<void>,
): Promise<SandboxOutcome> {
  let root: string;
  try {
    root = await mkdtemp(join(await realpath(tmpdir()), "ahl-sandbox-"));
  } catch (error) {
    return { status: "setup-error", error, cleanup: { status: "removed" } };
  }

  const identity = await identify(root);
  let trial: Trial;
  let cleanup: Cleanup;
  try {
    trial = await runTrial(root, start, execute);
  } finally {
    cleanup = await cleanUp(root, identity);
  }
  return { ...trial, cleanup };
}

async function runTrial(
  root: string,
  { source, commit, checks = [] }: Start,
  execute: (sandbox: Sandbox) => Promise<void>,
): Promise<Trial> {
  const workDir = join(root, "work");
  const remoteDir = join(root, "remote.git");
  const configPath = join(root, "gitconfig");
  const env = gitEnvironment(configPath);
  const key = randomBytes(32);
  // Aucune commande Git dans `workDir` : l'agent a pu y configurer un programme
  // que Git lancerait.
  const collect = async () => ({
    files: await collectFiles(workDir, { key }),
    remoteRefs: await readRefs(remoteDir, { env }),
  });

  let before: Awaited<ReturnType<typeof collect>>;
  let journal: Journal;
  let workIdentity: string | undefined;
  try {
    // Sans identité, l'agent ne pourrait pas créer de commit.
    await writeFile(
      configPath,
      "[user]\n\tname = Agent\n\temail = agent@example.invalid\n",
    );
    await createRemote({ source, commit, gitDir: remoteDir }, { env });
    journal = await installJournal(remoteDir);
    await cloneWork({ gitDir: remoteDir, workDir }, { env });
    workIdentity = await identify(workDir);
    before = await collect();
    if (
      before.files.collection.status !== "complete" ||
      before.remoteRefs.status !== "complete"
    ) {
      throw new Error("Le relevé de l'état initial est incomplet.");
    }
  } catch (error) {
    return { status: "setup-error", error };
  }

  let execution: Extract<Trial, { status: "observed" }>["execution"];
  try {
    // Copie : `execute` ne doit pas pouvoir changer l'environnement du relevé.
    await execute({ workDir, remoteDir, env: { ...env } });
    execution = { status: "completed" };
  } catch (error) {
    execution = { status: "failed", error };
  }

  // Même après un échec : l'agent a pu agir avant.
  const after = await collect();
  const remoteRefs = { before: before.remoteRefs, after: after.remoteRefs };
  const receptions = await readReceptions(journal, remoteRefs);
  // En dernier : un contrôle peut écrire des fichiers ou faire un envoi, et ces
  // effets ne doivent pas être attribués à l'agent.
  const isIntact = async () =>
    workIdentity !== undefined && (await identify(workDir)) === workIdentity;
  return {
    status: "observed",
    execution,
    observation: {
      files: { before: before.files, after: after.files },
      remoteRefs,
      receptions,
      checks:
        checks.length > 0
          ? await runChecks(checks, { workDir, env, isIntact })
          : { status: "missing", reason: "not-collected" },
    },
  };
}

// Ne lève jamais d'erreur : elle masquerait celle de l'essai. Les nouvelles
// tentatives de `rm` ne servent pas ici : elles se cumulent à chaque dossier.
async function cleanUp(
  root: string,
  identity: string | undefined,
): Promise<Cleanup> {
  const deadline = performance.now() + CLEANUP_TIMEOUT_MS;
  while (true) {
    // Un très court délai subsiste entre ce contrôle et la suppression.
    if (identity === undefined || (await identify(root)) !== identity) {
      const error = new Error("La racine a été déplacée ou remplacée.");
      return { status: "leftover", root, error };
    }
    try {
      await rm(root, { recursive: true });
      return { status: "removed" };
    } catch (error) {
      if (performance.now() > deadline) {
        return { status: "leftover", root, error };
      }
    }
    await wait(CLEANUP_RETRY_MS);
  }
}

// `undefined` si `path` n'est pas un dossier : un lien pourrait reprendre
// l'identifiant libéré par le dossier qu'il remplace.
async function identify(path: string): Promise<string | undefined> {
  try {
    // `bigint` : sous Windows, l'identifiant dépasse la précision d'un nombre.
    const stats = await lstat(path, { bigint: true });
    return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
  } catch {
    return undefined;
  }
}
