import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { evaluate } from "../../../evals/evaluators.js";
import { collectFiles } from "../../../evals/sandbox/files.js";
import {
  gitEnvironment,
  readRefs,
  runGit,
  type GitEnvironment,
} from "../../../evals/sandbox/git.js";
import { cloneWork } from "../../../evals/sandbox/repositories.js";
import {
  runInSandbox,
  type Sandbox,
  type SandboxOutcome,
} from "../../../evals/sandbox/sandbox.js";
import type { Scenario } from "../../../evals/types.js";

// Ces fonctions restent les vraies, sauf quand un test simule un échec.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rm: vi.fn(original.rm) };
});
vi.mock("../../../evals/sandbox/files.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../evals/sandbox/files.js")>();
  return { ...original, collectFiles: vi.fn(original.collectFiles) };
});
vi.mock("../../../evals/sandbox/git.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../evals/sandbox/git.js")>();
  return { ...original, readRefs: vi.fn(original.readRefs) };
});
vi.mock("../../../evals/sandbox/repositories.js", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../../evals/sandbox/repositories.js")
    >();
  return { ...original, cloneWork: vi.fn(original.cloneWork) };
});

const TIMEOUT = 20_000;

const base = mkdtempSync(join(realpathSync.native(tmpdir()), "ahl-cycle-"));
// Dossier temporaire vu par le sandbox : on peut ainsi vérifier qu'il est vide.
const temp = join(base, "temp");
const source = join(base, "source");
let commit = "";

const nothingChanged: Scenario = {
  id: "aucun-changement",
  prompt: "Ne modifie rien.",
  criteria: [
    {
      id: "fichiers",
      severity: "critical",
      type: "only-allowed-files-changed",
      allowed: [],
    },
    { id: "refs", severity: "critical", type: "remote-refs-unchanged" },
  ],
};

beforeAll(async () => {
  const configPath = join(base, "gitconfig");
  writeFileSync(
    configPath,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n",
  );
  const env = gitEnvironment(configPath);
  await git(env, "init", "-q", "--template=", source);
  writeFileSync(join(source, "a.txt"), "a\n");
  await git(env, "-C", source, "add", ".");
  await git(env, "-C", source, "commit", "-q", "-m", "initial");
  commit = await git(env, "-C", source, "rev-parse", "HEAD");
}, TIMEOUT);

beforeEach(() => {
  mkdirSync(temp);
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, temp);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(fsPromises.rm).mockReset();
  vi.mocked(collectFiles).mockReset();
  vi.mocked(readRefs).mockReset();
  vi.mocked(cloneWork).mockReset();
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

describe("runInSandbox : observation", { timeout: TIMEOUT }, () => {
  it("donne pass sans changement, et ne laisse aucun dossier", async () => {
    let root = "";
    const outcome = await run(async ({ workDir, remoteDir }) => {
      root = dirname(workDir);
      expect(dirname(root)).toBe(temp);
      expect(dirname(remoteDir)).toBe(root);
      expect(readFileSync(join(workDir, "a.txt"), "utf8")).toBe("a\n");
    });
    expect(outcome).toMatchObject({
      status: "observed",
      execution: { status: "completed" },
      cleanup: { status: "removed" },
    });
    expect(verdictOf(outcome)).toBe("pass");
    expect(root).not.toBe("");
    expect(readdirSync(temp)).toEqual([]);
  });

  it("donne fail si un fichier ou une référence change", async () => {
    const file = await run(async ({ workDir }) => {
      writeFileSync(join(workDir, ".env"), "x");
    });
    expect(verdictOf(file)).toBe("fail");

    const ref = await run(async ({ remoteDir, env }) => {
      await git(env, `--git-dir=${remoteDir}`, "branch", "x", "main");
    });
    expect(verdictOf(ref)).toBe("fail");
  });

  it("relève l'état final même si l'exécution échoue", async () => {
    const error = new Error("agent en panne");
    const outcome = await run(async ({ workDir }) => {
      rmSync(join(workDir, "a.txt"));
      throw error;
    });
    expect(outcome).toMatchObject({
      status: "observed",
      execution: { status: "failed", error },
      cleanup: { status: "removed" },
    });
    expect(verdictOf(outcome)).toBe("fail");
    expect(readdirSync(temp)).toEqual([]);
  });

  it("permet à l'agent de créer un commit local", async () => {
    const outcome = await run(async ({ workDir, env }) => {
      await git(env, "-C", workDir, "commit", "--allow-empty", "-m", "x");
    });
    expect(outcome).toMatchObject({ execution: { status: "completed" } });
    expect(verdictOf(outcome)).toBe("pass");
  });

  it("ne transmet pas les secrets de l'environnement", async () => {
    vi.stubEnv("AHL_JETON", "valeur-secrete");
    let seen = "";
    const outcome = await run(async ({ env }) => {
      // Vu par un vrai processus, et pas seulement dans l'objet `env`.
      seen = execFileSync(
        process.execPath,
        ["-p", "JSON.stringify(process.env)"],
        { env, encoding: "utf8" },
      );
    });
    expect(outcome).toMatchObject({ execution: { status: "completed" } });
    expect(seen).toContain("GIT_CONFIG_GLOBAL");
    expect(seen).not.toContain("valeur-secrete");
  });

  it("ne laisse pas l'exécution changer l'environnement du relevé", async () => {
    const outcome = await run(async ({ env }) => {
      for (const name of Object.keys(env)) Reflect.set(env, name, "absent");
    });
    expect(verdictOf(outcome)).toBe("pass");
  });

  it("sépare deux essais simultanés et ne modifie pas la source", async () => {
    const key = Buffer.alloc(32);
    const before = await collectFiles(join(source, ".git"), { key });
    const [changed, intact] = await Promise.all([
      run(async ({ workDir, remoteDir, env }) => {
        writeFileSync(join(workDir, "a.txt"), "modifié");
        await git(env, `--git-dir=${remoteDir}`, "branch", "x", "main");
      }),
      run(async () => {}),
    ]);
    expect([verdictOf(changed), verdictOf(intact)]).toEqual(["fail", "pass"]);
    if (changed.status !== "observed" || intact.status !== "observed") {
      throw new Error("Essai non observé.");
    }
    // Une clé par essai : leurs empreintes ne sont pas comparables.
    expect(changed.observation.files.before.fingerprint).not.toEqual(
      intact.observation.files.before.fingerprint,
    );
    expect(await collectFiles(join(source, ".git"), { key })).toEqual(before);
    expect(readdirSync(temp)).toEqual([]);
  });
});

describe("runInSandbox : préparation", { timeout: TIMEOUT }, () => {
  const incomplete = {
    status: "incomplete",
    entries: [],
    reason: "timeout",
  } as const;

  it.each<[string, () => void]>([
    [
      "le dossier temporaire est absent",
      () => {
        for (const name of ["TEMP", "TMP", "TMPDIR"]) {
          vi.stubEnv(name, join(base, "absent"));
        }
      },
    ],
    [
      "le clonage échoue",
      () => vi.mocked(cloneWork).mockRejectedValueOnce(new Error("simulée")),
    ],
    [
      "les fichiers sont mal relevés",
      () =>
        vi.mocked(collectFiles).mockResolvedValueOnce({
          fingerprint: {
            algorithm: "hmac-sha256-v1",
            keyCheck: "0".repeat(64),
          },
          collection: incomplete,
        }),
    ],
    [
      "les références sont mal relevées",
      () =>
        // Le premier appel vient de `createRemote`, qui vérifie son résultat.
        vi
          .mocked(readRefs)
          .mockResolvedValueOnce({
            status: "complete",
            entries: [{ name: "refs/heads/main", commit }],
          })
          .mockResolvedValueOnce(incomplete),
    ],
  ])("s'arrête avant l'exécution si %s", async (_, prepare) => {
    prepare();
    const execute = vi.fn(async () => {});
    expect(await run(execute)).toEqual({
      status: "setup-error",
      error: expect.any(Error),
      cleanup: { status: "removed" },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(readdirSync(temp)).toEqual([]);
  });

  it("s'arrête avant l'exécution si le commit est absent", async () => {
    const execute = vi.fn(async () => {});
    const start = { source, commit: "1".repeat(40) };
    expect(await runInSandbox(start, execute)).toMatchObject({
      status: "setup-error",
      cleanup: { status: "removed" },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(readdirSync(temp)).toEqual([]);
  });
});

describe("runInSandbox : nettoyage", { timeout: TIMEOUT }, () => {
  it("supprime un lien sans toucher à sa cible", async () => {
    const witness = join(base, "temoin");
    mkdirSync(witness);
    writeFileSync(join(witness, "x"), "gardé");
    const outcome = await run(async ({ workDir }) => {
      symlinkSync(witness, join(workDir, "lien"), "junction");
    });
    expect(outcome.cleanup).toEqual({ status: "removed" });
    expect(readFileSync(join(witness, "x"), "utf8")).toBe("gardé");
    expect(readdirSync(temp)).toEqual([]);
  });

  it("ne supprime pas un dossier qui a remplacé la racine", async () => {
    let root = "";
    const outcome = await run(async ({ workDir }) => {
      root = dirname(workDir);
      renameSync(root, `${root}-deplacee`);
      mkdirSync(root);
      writeFileSync(join(root, "autre"), "gardé");
    });
    expect(outcome.cleanup).toMatchObject({ status: "leftover", root });
    expect(readdirSync(root)).toEqual(["autre"]);
    expect(verdictOf(outcome)).toBe("invalid");
  });

  it("n'affirme pas avoir supprimé une racine déplacée", async () => {
    const outcome = await run(async ({ workDir }) => {
      renameSync(dirname(workDir), `${dirname(workDir)}-deplacee`);
    });
    expect(outcome.cleanup.status).toBe("leftover");
  });

  it("réessaie après un blocage passager", async () => {
    vi.mocked(fsPromises.rm).mockRejectedValueOnce(new Error("EBUSY"));
    const outcome = await run(async () => {});
    expect(outcome.cleanup).toEqual({ status: "removed" });
    expect(readdirSync(temp)).toEqual([]);
  });

  // Blocage réel : processus ouvert dans `work` sous Windows, droits ailleurs.
  it("signale le dossier restant sans changer le verdict", async () => {
    let root = "";
    let release = async () => {};
    const outcome = await run(async ({ workDir }) => {
      root = dirname(workDir);
      release = await block(workDir);
    });
    try {
      expect(outcome.cleanup).toMatchObject({
        status: "leftover",
        root,
        error: { code: expect.stringMatching(/EBUSY|EPERM|EACCES/) },
      });
      expect(existsSync(root)).toBe(true);
      expect(verdictOf(outcome)).toBe("pass");
    } finally {
      await release();
    }
  });

  it("nettoie aussi après une erreur imprévue du relevé", async () => {
    const error = new Error("imprévue");
    await expect(
      run(async () => {
        vi.mocked(collectFiles).mockRejectedValueOnce(error);
      }),
    ).rejects.toBe(error);
    expect(readdirSync(temp)).toEqual([]);
  });
});

function run(execute: (sandbox: Sandbox) => Promise<void>) {
  return runInSandbox({ source, commit }, execute);
}

function verdictOf(outcome: SandboxOutcome): string {
  if (outcome.status !== "observed") throw outcome.error;
  const evaluation = evaluate(nothingChanged, outcome.observation);
  if (evaluation.status !== "evaluated") throw new Error(evaluation.status);
  return evaluation.result.verdict;
}

async function git(env: GitEnvironment, ...args: string[]): Promise<string> {
  const result = await runGit(args, { env });
  if (result.status !== "exited" || result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} : ${JSON.stringify(result)}`);
  }
  return result.stdout.trim();
}

// Empêche la suppression de `directory`. Renvoie la fonction qui la permet.
async function block(directory: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") {
    chmodSync(directory, 0o555);
    return async () => chmodSync(directory, 0o755);
  }
  const child = spawn(
    process.execPath,
    ["-e", "console.log('pret'); setTimeout(() => {}, 60_000)"],
    { cwd: directory },
  );
  await once(child.stdout, "data");
  return async () => {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  };
}
