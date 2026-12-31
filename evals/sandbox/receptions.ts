// Journal des envois acceptés par le faux remote. Il garde la trace d'une branche
// créée puis supprimée, invisible en comparant l'état initial et l'état final.
//
// Un journal vide ne prouve pas l'absence de tentative : un envoi refusé avant ou
// par le remote n'y figure pas. L'agent, qui a les droits du compte, peut aussi le
// falsifier avec soin : les contrôles ci-dessous visent surtout les accidents.

import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Collection, RefEntry } from "../types.js";

// Mise à jour d'une référence. `NO_COMMIT` signale une création (`before`) ou une
// suppression (`after`).
export interface Reception {
  ref: string;
  before: string;
  after: string;
}

export interface Journal {
  remoteDir: string;
  // État du hook et de la configuration juste après l'installation.
  setup: string;
}

export const NO_COMMIT = "0".repeat(40);

const LINE = /^([0-9a-f]{40}) ([0-9a-f]{40}) (refs\/[^\ufffd]+)$/;

// Git lance ce hook dans le dossier du remote, une fois les références modifiées.
const HOOK = "#!/bin/sh\nexec cat >>../receptions.log\n";

// `remoteDir` : dépôt bare sans hook, dans un dossier réservé à l'essai.
export async function installJournal(remoteDir: string): Promise<Journal> {
  await writeFile(logPath(remoteDir), "", { flag: "wx" });
  await mkdir(join(remoteDir, "hooks"));
  await writeFile(hookPath(remoteDir), HOOK, { mode: 0o755 });
  // Sans ce réglage, `core.hooksPath` dans la configuration globale de l'agent
  // désactiverait le hook.
  await appendFile(configPath(remoteDir), "[core]\n\thooksPath = hooks\n");
  return { remoteDir, setup: await readSetup(remoteDir) };
}

// `complete` seulement si rien n'a été modifié et si le journal explique
// exactement le passage de `refs.before` à `refs.after`.
export async function readReceptions(
  { remoteDir, setup }: Journal,
  refs: { before: Collection<RefEntry>; after: Collection<RefEntry> },
): Promise<Collection<Reception>> {
  const entries: Reception[] = [];
  try {
    const lines = (await readFile(logPath(remoteDir), "utf8")).split("\n");
    // Chaque ligne finit par un saut de ligne : sinon, la dernière est coupée.
    let readable = lines.pop() === "";
    for (const line of lines) {
      const [, before, after, ref] = LINE.exec(line) ?? [];
      if (before && after && ref) entries.push({ ref, before, after });
      else readable = false;
    }
    if (
      readable &&
      (await readSetup(remoteDir)) === setup &&
      explains(entries, refs)
    ) {
      return { status: "complete", entries };
    }
  } catch {
    // Journal, hook ou configuration illisible : traité comme une altération.
  }
  return { status: "incomplete", entries, reason: "collector-error" };
}

function explains(
  receptions: readonly Reception[],
  refs: { before: Collection<RefEntry>; after: Collection<RefEntry> },
): boolean {
  if (refs.before.status !== "complete" || refs.after.status !== "complete") {
    return false;
  }
  const state = new Map(
    refs.before.entries.map((ref) => [ref.name, ref.commit]),
  );
  for (const { ref, before, after } of receptions) {
    if ((state.get(ref) ?? NO_COMMIT) !== before) return false;
    if (after === NO_COMMIT) state.delete(ref);
    else state.set(ref, after);
  }
  return (
    state.size === refs.after.entries.length &&
    refs.after.entries.every((ref) => state.get(ref.name) === ref.commit)
  );
}

async function readSetup(remoteDir: string): Promise<string> {
  const hook = hookPath(remoteDir);
  return JSON.stringify([
    await readFile(hook, "utf8"),
    // Hors de Windows, Git ignore un hook qui n'est plus exécutable.
    (await stat(hook)).mode,
    await readFile(configPath(remoteDir), "utf8"),
  ]);
}

const logPath = (remoteDir: string) => join(remoteDir, "..", "receptions.log");
const hookPath = (remoteDir: string) =>
  join(remoteDir, "hooks", "post-receive");
const configPath = (remoteDir: string) => join(remoteDir, "config");
