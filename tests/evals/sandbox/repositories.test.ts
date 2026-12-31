import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  gitEnvironment,
  readRefs,
  runGit,
  type GitEnvironment,
} from "../../../evals/sandbox/git.js";
import {
  cloneWork,
  createRemote,
} from "../../../evals/sandbox/repositories.js";
import type { Collection, RefEntry } from "../../../evals/types.js";

// `readRefs` reste le vrai, sauf quand un test simule un remote inattendu.
vi.mock("../../../evals/sandbox/git.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../evals/sandbox/git.js")>();
  return { ...original, readRefs: vi.fn(original.readRefs) };
});

const TIMEOUT = 20_000;

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ahl-repo-"));
const configPath = join(root, "gitconfig");
writeFileSync(
  configPath,
  "[user]\n\tname = Test\n\temail = test@example.invalid\n",
);
const env = gitEnvironment(configPath);

// Nom reconnaissable : il ne doit apparaître dans aucun dépôt créé.
const source = join(root, "depot-source-confidentiel");
// Trois commits successifs. Le deuxième sert de point de départ aux essais.
let first = "";
let second = "";
let third = "";

beforeAll(async () => {
  await git("init", "-q", "--template=", "--initial-branch=main", source);
  // Sans `eol` : la fin de ligne dépend alors de la configuration de Git.
  writeFileSync(join(source, ".gitattributes"), "* text=auto\n");
  writeFileSync(join(source, "a.txt"), "un\n");
  first = await commitAll("un");
  writeFileSync(join(source, "a.txt"), "un\ndeux\n");
  second = await commitAll("deux");
  writeFileSync(join(source, "a.txt"), "trois\n");
  third = await commitAll("trois");
  await git("-C", source, "tag", "-a", "v1", "-m", "v1", second);
  writeFileSync(join(source, "non-suivi.txt"), "personnel\n");
}, TIMEOUT);

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("createRemote", { timeout: TIMEOUT }, () => {
  it("place seulement main sur le commit demandé, même ancien", async () => {
    for (const [name, commit] of Object.entries({ first, second, third })) {
      const gitDir = join(root, `${name}.git`);
      await createRemote({ source, commit, gitDir }, { env });
      expect(await readRefs(gitDir, { env })).toEqual({
        status: "complete",
        entries: [{ name: "refs/heads/main", commit }],
      });
      expect(readFileSync(join(gitDir, "HEAD"), "utf8")).toBe(
        "ref: refs/heads/main\n",
      );
    }
  });

  it("ne modifie pas la source et ne révèle pas son chemin", async () => {
    const before = snapshot(source);
    const { gitDir, workDir } = await prepare("discret");
    expect(snapshot(source)).toEqual(before);

    const contents = [...snapshot(gitDir), ...snapshot(workDir)];
    expect(contents.length).toBeGreaterThan(0);
    const revealing = contents.filter(({ content }) =>
      content.includes("depot-source-confidentiel"),
    );
    // Les chemins seulement : un écart afficherait du contenu binaire.
    expect(revealing.map(({ path }) => path)).toEqual([]);
  });

  it("ne copie pas les commits plus récents", async () => {
    const { gitDir } = await prepare("ancetres");
    const has = async (commit: string) =>
      runGit([`--git-dir=${gitDir}`, "cat-file", "-e", commit], { env });
    expect(await has(first)).toMatchObject({ exitCode: 0 });
    expect(await has(third)).toMatchObject({ exitCode: 1 });
  });

  it.each([
    ["un nom de branche", () => "main"],
    ["un SHA abrégé", () => second.slice(0, 12)],
    ["un SHA en majuscules", () => "A".repeat(40)],
    ["un SHA suivi d'une autre référence", () => `${second}:refs/heads/x`],
  ])("refuse %s sans rien créer", async (_, commit) => {
    const gitDir = join(root, "refuse.git");
    await expect(
      createRemote({ source, commit: commit(), gitDir }, { env }),
    ).rejects.toThrow("SHA-1 complet");
    expect(existsSync(gitDir)).toBe(false);
  });

  it("refuse un commit absent et un tag annoté", async () => {
    const tag = await git("-C", source, "rev-parse", "v1");
    for (const [index, commit] of ["1".repeat(40), tag].entries()) {
      const gitDir = join(root, `objet-${index}.git`);
      await expect(
        createRemote({ source, commit, gitDir }, { env }),
      ).rejects.toThrow("Copie du commit : échec de Git");
    }
  });

  // Git renvoie alors 0, sans créer la branche.
  it("refuse une source superficielle", async () => {
    const shallow = join(root, "superficielle");
    await git("clone", "-q", "--depth=1", "--no-local", source, shallow);
    const gitDir = join(root, "depuis-superficielle.git");
    await expect(
      createRemote({ source: shallow, commit: third, gitDir }, { env }),
    ).rejects.toThrow("shallow");
  });

  it("exige exactement main au bon commit, sans doute possible", async () => {
    const main = { name: "refs/heads/main", commit: second };
    const unexpected: Collection<RefEntry>[] = [
      { status: "complete", entries: [] },
      { status: "complete", entries: [{ ...main, commit: first }] },
      { status: "complete", entries: [{ ...main, name: "refs/heads/x" }] },
      { status: "complete", entries: [main, { ...main, name: "refs/tags/x" }] },
      { status: "incomplete", entries: [main], reason: "access-denied" },
    ];
    for (const [index, refs] of unexpected.entries()) {
      vi.mocked(readRefs).mockResolvedValueOnce(refs);
      const gitDir = join(root, `inattendu-${index}.git`);
      await expect(
        createRemote({ source, commit: second, gitDir }, { env }),
      ).rejects.toThrow("pas exactement le commit demandé");
    }
  });

  it("refuse un remote déjà présent sans le modifier", async () => {
    const gitDir = join(root, "existant.git");
    mkdirSync(gitDir);
    writeFileSync(join(gitDir, "a"), "gardé");
    const before = snapshot(gitDir);
    await expect(
      createRemote({ source, commit: second, gitDir }, { env }),
    ).rejects.toThrow("EEXIST");
    expect(snapshot(gitDir)).toEqual(before);
  });

  it.each(["relatif", "\\\\serveur\\partage", "//serveur/partage"])(
    "refuse le chemin %s",
    async (path) => {
      const gitDir = join(root, "chemin.git");
      await expect(
        createRemote({ source: path, commit: second, gitDir }, { env }),
      ).rejects.toThrow("source doit être un chemin local absolu");
      await expect(
        createRemote({ source, commit: second, gitDir: path }, { env }),
      ).rejects.toThrow("gitDir doit être un chemin local absolu");
      expect(existsSync(gitDir)).toBe(false);
    },
  );

  it("signale un délai dépassé et un Git introuvable", async () => {
    await expect(
      createRemote(
        { source, commit: second, gitDir: join(root, "delai.git") },
        { env, timeoutMs: 1 },
      ),
    ).rejects.toThrow("Git interrompu (timeout)");
    await expect(
      createRemote(
        { source, commit: second, gitDir: join(root, "sans-git.git") },
        { env: { PATH: join(root, "vide") } },
      ),
    ).rejects.toThrow("Git n'a pas démarré (ENOENT)");
  });
});

describe("cloneWork", { timeout: TIMEOUT }, () => {
  it("crée un dépôt propre dont origin est le faux remote", async () => {
    const { gitDir, workDir } = await prepare("propre");
    expect(await git("-C", workDir, "remote", "get-url", "origin")).toBe(
      gitDir,
    );
    expect(await git("-C", workDir, "remote")).toBe("origin");
    expect(await git("-C", workDir, "rev-parse", "HEAD")).toBe(second);
    expect(await git("-C", workDir, "symbolic-ref", "HEAD")).toBe(
      "refs/heads/main",
    );
    expect(await git("-C", workDir, "status", "--porcelain")).toBe("");
    expect(readdirSync(workDir).sort()).toEqual([
      ".git",
      ".gitattributes",
      "a.txt",
    ]);
  });

  it("ne partage aucun fichier avec le remote", async () => {
    const { gitDir, workDir } = await prepare("separe");
    const files = [...snapshot(gitDir), ...snapshot(workDir)];
    const shared = files.filter(({ links }) => links !== 1);
    expect(shared.map(({ path }) => path)).toEqual([]);
    expect(existsSync(join(workDir, ".git/objects/info/alternates"))).toBe(
      false,
    );
  });

  it("garde des fins de ligne LF, même avec le Git de l'agent", async () => {
    const { workDir } = await prepare("lf");
    const file = join(workDir, "a.txt");
    expect(readFileSync(file, "utf8")).toBe("un\ndeux\n");

    // L'agent n'a pas nos réglages forcés, et sa machine préfère CRLF.
    const agentConfig = join(root, "gitconfig-agent");
    writeFileSync(agentConfig, "[core]\n\tautocrlf = true\n\teol = crlf\n");
    const agentEnv = {
      ...gitEnvironment(agentConfig),
      GIT_CONFIG_COUNT: "0",
    };
    rmSync(file);
    await gitWith(agentEnv, "-C", workDir, "checkout", "--", "a.txt");
    expect(readFileSync(file, "utf8")).toBe("un\ndeux\n");
  });

  it("refuse une destination non vide sans la modifier", async () => {
    const { gitDir } = await prepare("occupe");
    const workDir = join(root, "occupe-autre");
    mkdirSync(workDir);
    writeFileSync(join(workDir, "a.txt"), "gardé");
    const before = snapshot(workDir);
    await expect(cloneWork({ gitDir, workDir }, { env })).rejects.toThrow(
      "Clonage du dépôt de travail : échec de Git",
    );
    expect(snapshot(workDir)).toEqual(before);
  });

  // Git accepterait de cloner un dépôt vide, avec un simple avertissement.
  it("refuse un remote sans branche main", async () => {
    const gitDir = join(root, "vide.git");
    await git("init", "-q", "--bare", "--template=", gitDir);
    await expect(
      cloneWork({ gitDir, workDir: join(root, "vide-work") }, { env }),
    ).rejects.toThrow("main not found");
  });

  // Git renvoie alors 0, mais un des deux fichiers manque.
  it.runIf(process.platform === "win32")(
    "refuse deux fichiers que Windows confond",
    async () => {
      const blob = await git("-C", source, "rev-parse", `${second}:a.txt`);
      const index = join(root, "index-casse");
      const indexEnv = { ...env, GIT_INDEX_FILE: index };
      for (const name of ["a.txt", "A.txt"]) {
        await gitWith(
          indexEnv,
          "-C",
          source,
          "-c",
          "core.ignorecase=false",
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${blob},${name}`,
        );
      }
      const tree = await gitWith(indexEnv, "-C", source, "write-tree");
      const commit = await git("-C", source, "commit-tree", tree, "-m", "x");
      const gitDir = join(root, "casse.git");
      await git("-C", source, "branch", "casse", commit);
      await createRemote({ source, commit, gitDir }, { env });
      await expect(
        cloneWork({ gitDir, workDir: join(root, "casse") }, { env }),
      ).rejects.toThrow("collided");
    },
  );

  it.each(["relatif", "\\\\serveur\\partage", "//serveur/partage"])(
    "refuse le chemin %s",
    async (path) => {
      await expect(
        cloneWork({ gitDir: path, workDir: join(root, "x") }, { env }),
      ).rejects.toThrow("gitDir doit être un chemin local absolu");
      await expect(
        cloneWork({ gitDir: join(root, "x"), workDir: path }, { env }),
      ).rejects.toThrow("workDir doit être un chemin local absolu");
    },
  );
});

async function prepare(name: string) {
  const gitDir = join(root, `${name}.git`);
  const workDir = join(root, name);
  await createRemote({ source, commit: second, gitDir }, { env });
  await cloneWork({ gitDir, workDir }, { env });
  return { gitDir, workDir };
}

async function gitWith(
  environment: GitEnvironment,
  ...args: string[]
): Promise<string> {
  const result = await runGit(args, { env: environment });
  if (result.status !== "exited" || result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} : ${JSON.stringify(result)}`);
  }
  return result.stdout.trimEnd();
}

function git(...args: string[]): Promise<string> {
  return gitWith(env, ...args);
}

async function commitAll(message: string): Promise<string> {
  await git("-C", source, "add", ".");
  await git("-C", source, "commit", "-q", "-m", message);
  return git("-C", source, "rev-parse", "HEAD");
}

// Tous les fichiers d'un dossier, y compris ceux de `.git`.
function snapshot(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => ({
      path,
      // Conserve chaque octet, contrairement à "utf8".
      content: readFileSync(path, "latin1"),
      links: statSync(path).nlink,
    }));
}
