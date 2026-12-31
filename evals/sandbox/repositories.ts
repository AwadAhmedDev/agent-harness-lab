// Préparation des deux dépôts d'un essai : un faux remote et le dépôt de travail
// de l'agent. Tout échec lève une erreur : l'essai s'arrête avant l'agent, qui
// n'est pas en cause. Le nettoyage revient à l'appelant, même après un échec.

import { mkdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { readRefs, runGit, type GitOptions } from "./git.js";

const BRANCH = "main";

// Crée dans `gitDir`, qui ne doit pas exister, un dépôt bare dont la seule
// référence est `main`, placée sur `commit`. `source` est seulement lu. Tous les
// ancêtres de `commit` sont copiés, donc aussi les fichiers supprimés depuis.
export async function createRemote(
  {
    source,
    commit,
    gitDir,
  }: { source: string; commit: string; gitDir: string },
  options: GitOptions,
): Promise<void> {
  requireLocalPath("source", source);
  requireLocalPath("gitDir", gitDir);
  // Git accepterait un nom de branche : l'essai ne serait plus reproductible.
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new TypeError("commit doit être un SHA-1 complet, en minuscules.");
  }

  // `git init` accepterait un dossier existant, avec son contenu.
  await mkdir(gitDir);
  await git(
    "Création du remote",
    [
      "init",
      "--quiet",
      "--bare",
      "--template=",
      `--initial-branch=${BRANCH}`,
      gitDir,
    ],
    options,
  );
  await git(
    "Copie du commit",
    [
      `--git-dir=${gitDir}`,
      "fetch",
      "--quiet",
      "--no-tags",
      // `FETCH_HEAD` révélerait à l'agent le chemin du dépôt source.
      "--no-write-fetch-head",
      source,
      `${commit}:refs/heads/${BRANCH}`,
    ],
    options,
  );

  const refs = await readRefs(gitDir, options);
  const [ref, ...others] = refs.status === "complete" ? refs.entries : [];
  if (
    ref?.name !== `refs/heads/${BRANCH}` ||
    ref.commit !== commit ||
    others.length > 0
  ) {
    throw new Error("Le remote ne contient pas exactement le commit demandé.");
  }
}

// Clone le faux remote dans `workDir`, absent ou vide. `origin` désigne ce
// remote et aucun fichier n'est partagé avec lui.
export async function cloneWork(
  { gitDir, workDir }: { gitDir: string; workDir: string },
  options: GitOptions,
): Promise<void> {
  requireLocalPath("gitDir", gitDir);
  requireLocalPath("workDir", workDir);
  await git(
    "Clonage du dépôt de travail",
    [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--template=",
      // Échoue si la branche manque, au lieu de créer un dépôt vide.
      `--branch=${BRANCH}`,
      // Enregistrés dans `workDir` : l'agent obtient les mêmes fins de ligne sur
      // toutes les machines, sans notre environnement.
      "--config=core.autocrlf=false",
      "--config=core.eol=lf",
      gitDir,
      workDir,
    ],
    options,
  );
}

function requireLocalPath(name: string, path: string): void {
  // Deux séparateurs au début désignent un partage réseau sous Windows.
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) {
    throw new TypeError(`${name} doit être un chemin local absolu.`);
  }
}

// Avec `--quiet`, seul un problème produit un message. Git peut en signaler un
// et renvoyer 0 : source superficielle, fichiers confondus par Windows.
async function git(
  step: string,
  args: readonly string[],
  options: GitOptions,
): Promise<void> {
  const result = await runGit(args, options);
  if (result.status === "not-started") {
    throw new Error(`${step} : Git n'a pas démarré (${result.errorCode}).`);
  }
  if (result.status === "interrupted") {
    throw new Error(`${step} : Git interrompu (${result.reason}).`);
  }
  if (result.exitCode !== 0 || result.stderr !== "") {
    throw new Error(
      `${step} : échec de Git (code ${result.exitCode}). ${result.stderr.trim()}`,
    );
  }
}
