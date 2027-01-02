// Exécution de Git pour le sandbox. Cette isolation évite les accidents et rend
// les résultats reproductibles. Ce n'est pas une frontière de sécurité :
// - la configuration locale d'un dépôt reste lue et peut lancer des programmes ;
// - le protocole `file` couvre aussi les partages Windows (`\\serveur\partage`),
//   donc un appelant ne doit fournir que des chemins locaux ;
// - un processus lancé par Git peut survivre à l'arrêt de Git.

import { spawn } from "node:child_process";
import { lstat, opendir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Collection, CollectionIssue, RefEntry } from "../types.js";

export type GitEnvironment = Readonly<Record<string, string>>;

export interface GitOptions {
  env: GitEnvironment;
  // Entier de 1 à 2 147 483 647. Toute autre valeur est refusée.
  timeoutMs?: number;
}

export type GitResult =
  | { status: "exited"; exitCode: number; stdout: string; stderr: string }
  // Les sorties peuvent alors être partielles. "stream-error" : la lecture de
  // stdout ou de stderr a échoué.
  | {
      status: "interrupted";
      reason: "timeout" | "signal" | "output-limit" | "stream-error";
      stdout: string;
      stderr: string;
    }
  // `errorCode` : code Node.js, par exemple "ENOENT" si Git est introuvable.
  | { status: "not-started"; errorCode: string };

const DEFAULT_TIMEOUT_MS = 30_000;
// Au-delà, Node.js appliquerait un délai de 1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647;
// En octets, pour stdout et stderr réunis.
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

// Transmis par l'environnement, ces réglages l'emportent sur la configuration
// du dépôt. Git ne les transmet pas forcément au processus qui reçoit un envoi.
const FORCED_CONFIG = [
  ["core.autocrlf", "false"],
  ["core.longpaths", "true"],
  // Par défaut, Git lirait ces deux fichiers dans le dossier personnel.
  ["core.attributesFile", ""],
  ["core.excludesFile", ""],
  ["credential.helper", ""],
  ["gc.auto", "0"],
  ["gc.autoDetach", "false"],
  ["maintenance.auto", "false"],
  ["receive.autogc", "false"],
] as const;

// Seules variables héritées, en majuscules : trouver et lancer des programmes,
// écrire des fichiers temporaires. Tout le reste peut contenir un secret. Sous
// Windows, Node.js ajoute de lui-même quelques variables du compte, comme
// `USERPROFILE`, à chaque processus lancé.
const INHERITED = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
]);

// Environnement réduit à `INHERITED` et aux réglages de Git. `configPath`
// remplace la configuration personnelle ; un fichier absent équivaut à un
// fichier vide.
export function gitEnvironment(configPath: string): GitEnvironment {
  if (!isAbsolute(configPath)) {
    throw new TypeError("configPath doit être un chemin absolu.");
  }

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    // Windows ne distingue pas la casse des noms de variables.
    if (value !== undefined && INHERITED.has(name.toUpperCase())) {
      env[name] = value;
    }
  }

  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = configPath;
  env.GIT_ALLOW_PROTOCOL = "file";
  env.GIT_TERMINAL_PROMPT = "0";
  // Vide plutôt qu'absente : sinon Git se rabat sur `SSH_ASKPASS`.
  env.GIT_ASKPASS = "";

  env.GIT_CONFIG_COUNT = String(FORCED_CONFIG.length);
  FORCED_CONFIG.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

// Pas d'option pour le dossier courant : sous Windows, un `git.exe` qui s'y
// trouve serait lancé à la place du vrai. Utiliser `-C <dossier>` dans `args`.
export function runGit(
  args: readonly string[],
  { env, timeoutMs = DEFAULT_TIMEOUT_MS }: GitOptions,
): Promise<GitResult> {
  return new Promise((resolve) => {
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_TIMEOUT_MS
    ) {
      // Rejette la promesse : l'appelant est en cause, pas Git.
      throw new RangeError(
        `timeoutMs doit être un entier de 1 à ${MAX_TIMEOUT_MS}.`,
      );
    }

    const start = () =>
      spawn("git", args, {
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

    let child: ReturnType<typeof start>;
    try {
      child = start();
    } catch (error) {
      resolve({ status: "not-started", errorCode: errorCodeOf(error) });
      return;
    }

    // Sans identifiant, Git n'a pas démarré et Node.js va émettre "error". Selon
    // la cause, les flux sont absents (EMFILE) ou émettent aussi leur propre
    // erreur (EAGAIN), qui arrêterait le harness si personne ne l'écoutait.
    if (child.pid === undefined) {
      child.on("error", (error) => {
        resolve({ status: "not-started", errorCode: errorCodeOf(error) });
      });
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});
      return;
    }

    const stdout: Capture = { length: 0 };
    const stderr: Capture = { length: 0 };
    let settled = false;

    // Seul le premier événement décide du résultat : les suivants sont ignorés.
    function settle(result: GitResult): void {
      settled = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      resolve(result);
    }

    // Décodé à la fin seulement : un caractère peut être réparti sur deux blocs.
    const output = () => ({ stdout: decode(stdout), stderr: decode(stderr) });

    function interrupt(
      reason: "timeout" | "output-limit" | "stream-error",
    ): void {
      if (settled) return;
      settle({ status: "interrupted", reason, ...output() });
      child.kill("SIGKILL");
      // Un descendant encore actif peut garder ces flux ouverts : ne pas
      // l'attendre, ni retenir le processus courant.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }

    function collect(target: Capture, chunk: Buffer): void {
      // Le bloc qui dépasse le plafond n'est pas conservé, même en partie.
      if (stdout.length + stderr.length + chunk.length > MAX_OUTPUT_BYTES) {
        interrupt("output-limit");
        return;
      }
      target.buffer ??= Buffer.allocUnsafe(MAX_OUTPUT_BYTES);
      chunk.copy(target.buffer, target.length);
      target.length += chunk.length;
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.stdout.on("error", () => interrupt("stream-error"));
    child.stderr.on("error", () => interrupt("stream-error"));

    const timer = setTimeout(() => interrupt("timeout"), timeoutMs);

    // Git a démarré : une erreur tardive, comme un arrêt refusé, ne décide pas
    // du résultat. Sans écouteur, elle arrêterait le harness.
    child.on("error", () => {});

    // "close" et non "exit" : les sorties sont alors entièrement lues.
    child.on("close", (exitCode) => {
      if (settled) return;
      settle(
        exitCode === null
          ? { status: "interrupted", reason: "signal", ...output() }
          : { status: "exited", exitCode, ...output() },
      );
    });
  });
}

// Sortie copiée dans un tampon de taille fixe, créé à la première donnée. La
// mémoire utilisée ne dépend donc pas du nombre de blocs reçus.
interface Capture {
  buffer?: Buffer;
  length: number;
}

function decode({ buffer, length }: Capture): string {
  // Le reste du tampon n'est pas initialisé : ne jamais le lire.
  return buffer?.toString("utf8", 0, length) ?? "";
}

// Lit toutes les références sous `refs/`, mais pas `HEAD`. Pour un tag annoté,
// `commit` contient l'identifiant de l'objet tag : son remplacement reste ainsi
// visible, même s'il désigne le même commit.
//
// Précondition, non vérifiée ici : le dépôt reste au repos pendant la collecte
// et aucune autre opération ne modifie ses références. La lecture par Git, puis
// l'inspection des dossiers, ne forment pas une photographie atomique : un
// changement entre les deux peut donner `complete` à tort.
//
// `timeoutMs` s'applique à Git, puis de nouveau au parcours des dossiers : les
// deux délais s'ajoutent, donc la durée totale peut dépasser `timeoutMs`. Celui
// du parcours n'est contrôlé qu'entre les opérations sur les fichiers et ne peut
// pas interrompre un appel système bloqué : il n'y a pas de durée maximale.
//
// Limite : `git for-each-ref` peut omettre sans erreur une référence symbolique
// pendante, dont la cible n'existe pas. Le parcours vérifie les dossiers, pas le
// contenu des fichiers : ce cas reste invisible, même avec `complete`.
export async function readRefs(
  gitDir: string,
  options: GitOptions,
): Promise<Collection<RefEntry>> {
  const result = await runGit(
    [
      `--git-dir=${gitDir}`,
      "for-each-ref",
      "--format=%(objectname) %(refname)",
    ],
    options,
  );
  if (result.status === "not-started") {
    return { status: "incomplete", entries: [], reason: "collector-error" };
  }

  const lines = result.stdout.split("\n");
  // Ce qui suit le dernier saut de ligne est vide, ou coupé et donc trompeur.
  const remainder = lines.pop();
  const entries: RefEntry[] = [];
  for (const line of lines) {
    const entry = parseRef(line);
    if (entry) entries.push(entry);
  }

  if (result.status === "interrupted") {
    const reason = result.reason === "timeout" ? "timeout" : "collector-error";
    return { status: "incomplete", entries, reason };
  }

  const reliable =
    result.exitCode === 0 &&
    // Git ignore une référence corrompue avec un simple avertissement.
    result.stderr === "" &&
    remainder === "" &&
    entries.length === lines.length &&
    new Set(entries.map((entry) => entry.name)).size === entries.length;
  if (!reliable) {
    return { status: "incomplete", entries, reason: "collector-error" };
  }

  const reason = await findUnverifiedRefs(gitDir, options.timeoutMs);
  return reason
    ? { status: "incomplete", entries, reason }
    : { status: "complete", entries };
}

// Git peut ignorer, sans rien signaler, un dossier ou un fichier de références
// inaccessible. Renvoie la raison pour laquelle `refs/` n'a pas pu être vérifié
// en entier, ou `undefined`. Un lien n'est jamais suivi : son contenu reste inconnu.
async function findUnverifiedRefs(
  gitDir: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<CollectionIssue | undefined> {
  const deadline = performance.now() + timeoutMs;
  const refs = join(gitDir, "refs");
  const pending = [refs];
  try {
    // `opendir` suivrait un lien placé à la racine du parcours.
    if (!(await lstat(refs)).isDirectory()) return "collector-error";
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      for await (const entry of await opendir(path)) {
        if (performance.now() > deadline) return "timeout";
        if (entry.isDirectory()) pending.push(join(path, entry.name));
        else if (!entry.isFile()) return "collector-error";
        // Un dossier peut se lister sans donner accès à ses fichiers. Pour un
        // sous-dossier, `opendir` échouera.
        else await lstat(join(path, entry.name));
      }
      // Un dossier vide n'entre pas dans la boucle précédente.
      if (performance.now() > deadline) return "timeout";
    }
    return undefined;
  } catch (error) {
    const code = errorCodeOf(error);
    return code === "EACCES" || code === "EPERM"
      ? "access-denied"
      : "collector-error";
  }
}

function parseRef(line: string): RefEntry | undefined {
  // Git interdit les espaces et caractères de contrôle dans un nom. U+FFFD
  // signale des octets illisibles : deux noms différents seraient confondus.
  const match =
    /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/[^\x00-\x20\x7f\ufffd]+)$/.exec(line);
  const [, commit, name] = match ?? [];
  return commit && name ? { name, commit } : undefined;
}

export function errorCodeOf(error: unknown): string {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "UNKNOWN";
}
