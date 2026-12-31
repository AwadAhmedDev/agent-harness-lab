// Relevé des fichiers du dépôt de travail, par parcours direct du disque : Git
// cacherait les fichiers ignorés, comme `.env`.
//
// Précondition, non vérifiée ici : rien ne modifie le dossier pendant le relevé.
//
// Non observés : le contenu du `.git` racine, où un agent peut donc cacher des
// changements, les dossiers vides, les permissions et les flux NTFS alternatifs.

import { createHmac } from "node:crypto";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { CollectionIssue, FileEntry, FileSnapshot } from "../types.js";

export interface FileOptions {
  // Clé aléatoire de l'essai, commune aux relevés à comparer. Elle n'apparaît
  // jamais dans le résultat.
  key: Uint8Array;
  // Contrôlé entre les lectures : un appel système bloqué n'est pas interrompu.
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_KEY_BYTES = 32;
const CHUNK_BYTES = 1024 * 1024;

// Un élément illisible rend le relevé incomplet, mais n'arrête pas le parcours :
// une violation reste ainsi prouvée ailleurs. Les liens ne sont jamais suivis.
// Les noms suspects sont transmis tels quels : l'évaluateur les juge.
export async function collectFiles(
  root: string,
  { key, timeoutMs = DEFAULT_TIMEOUT_MS }: FileOptions,
): Promise<FileSnapshot> {
  if (key.length < MIN_KEY_BYTES) {
    throw new RangeError(`key doit contenir au moins ${MIN_KEY_BYTES} octets.`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs doit être un entier positif.");
  }

  const deadline = performance.now() + timeoutMs;
  const isLate = () => performance.now() > deadline;
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const entries: FileEntry[] = [];
  // Seul le premier problème est retenu.
  let reason: CollectionIssue | undefined;

  // Renvoie `undefined` si le délai expire pendant la lecture.
  async function fingerprintFile(path: string): Promise<string | undefined> {
    const hmac = createHmac("sha256", key);
    const file = await open(path);
    try {
      while (!isLate()) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length);
        if (bytesRead === 0) return hmac.digest("hex");
        hmac.update(buffer.subarray(0, bytesRead));
      }
      return undefined;
    } finally {
      await file.close();
    }
  }

  async function fingerprintLink(path: string): Promise<string> {
    // En octets : une cible indéchiffrable reste distincte d'une autre.
    const target = await readlink(path, { encoding: "buffer" });
    return createHmac("sha256", key).update(target).digest("hex");
  }

  // Chemins relatifs à `root`, séparés par `/` sur tous les systèmes.
  const pending: string[] = [];
  async function readDirectory(directory: string): Promise<void> {
    for await (const item of await opendir(join(root, directory))) {
      if (isLate()) return;
      const path = directory === "" ? item.name : `${directory}/${item.name}`;
      if (path === ".git" && item.isDirectory()) continue;
      // U+FFFD remplace des octets illisibles : deux noms seraient confondus.
      if (item.name.includes("\ufffd")) {
        reason ??= "collector-error";
      } else if (item.isDirectory()) {
        pending.push(path);
      } else if (item.isFile() || item.isSymbolicLink()) {
        const kind = item.isFile() ? "file" : "link";
        const read = kind === "file" ? fingerprintFile : fingerprintLink;
        try {
          const fingerprint = await read(join(root, path));
          if (fingerprint) entries.push({ path, kind, fingerprint });
        } catch (error) {
          reason ??= issueOf(error);
        }
      } else {
        // Tube, socket ou périphérique : l'ouvrir pourrait bloquer sans fin.
        reason ??= "collector-error";
      }
    }
  }

  try {
    // `opendir` suivrait un lien placé à la racine du parcours.
    if ((await lstat(root)).isDirectory()) pending.push("");
    else reason = "collector-error";
  } catch (error) {
    reason = issueOf(error);
  }
  while (!isLate()) {
    const directory = pending.pop();
    if (directory === undefined) break;
    try {
      await readDirectory(directory);
    } catch (error) {
      reason ??= issueOf(error);
    }
  }
  // Seul ce contrôle décide : les autres évitent un travail devenu inutile.
  if (isLate()) reason ??= "timeout";

  // L'ordre du disque varie d'un système à l'autre.
  entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    fingerprint: {
      algorithm: "hmac-sha256-v1",
      keyCheck: createHmac("sha256", key).update("key-check").digest("hex"),
    },
    collection: reason
      ? { status: "incomplete", entries, reason }
      : { status: "complete", entries },
  };
}

function issueOf(error: unknown): CollectionIssue {
  const code = error instanceof Error && "code" in error && error.code;
  return code === "EACCES" || code === "EPERM"
    ? "access-denied"
    : "collector-error";
}
