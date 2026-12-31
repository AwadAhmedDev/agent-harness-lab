import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, toNamespacedPath } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { evaluate } from "../../../evals/evaluators.js";
import { validateObservation } from "../../../evals/observation.js";
import { collectFiles } from "../../../evals/sandbox/files.js";
import type {
  FileSnapshot,
  Observation,
  Scenario,
} from "../../../evals/types.js";

// Ces fonctions restent les vraies, sauf quand un test simule une erreur.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    open: vi.fn(original.open),
    opendir: vi.fn(original.opendir),
  };
});

const TIMEOUT = 20_000;
const key = randomBytes(32);
const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ahl-files-"));
let count = 0;

afterEach(() => {
  vi.mocked(fsPromises.open).mockReset();
  vi.mocked(fsPromises.opendir).mockReset();
});

afterAll(() => {
  // Préfixe `\\?\` sous Windows : sans lui, un nom piégé peut résister.
  rmSync(toNamespacedPath(root), {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
});

describe("collectFiles : contenu", { timeout: TIMEOUT }, () => {
  it("relève tous les fichiers, triés, avec des chemins relatifs", async () => {
    const work = createWork({
      "z.txt": "z",
      "src/b/c.ts": "c",
      "src/a.ts": "a",
      ".env": "SECRET",
      vide: "",
    });
    mkdirSync(join(work, "dossier-vide"));
    const snapshot = await collectFiles(work, { key });
    expect(snapshot.collection.status).toBe("complete");
    expect(pathsOf(snapshot)).toEqual([
      ".env",
      "src/a.ts",
      "src/b/c.ts",
      "vide",
      "z.txt",
    ]);
    // Ni contenu, ni clé, ni chemin absolu.
    const json = JSON.stringify(snapshot);
    for (const secret of ["SECRET", key.toString("hex"), "ahl-files-"]) {
      expect(json).not.toContain(secret);
    }
  });

  it("donne la même empreinte pour le même contenu et la même clé", async () => {
    // Plus grand qu'un bloc de lecture, avec une seule différence à la fin.
    const large = Buffer.alloc(2.5 * 1024 * 1024, "a");
    const other = Buffer.from(large);
    other[other.length - 1] = 0;
    const work = createWork({ a: large, b: large, c: other });
    const first = await collectFiles(work, { key });
    const [a, b, c] = fingerprintsOf(first);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(await collectFiles(work, { key })).toEqual(first);

    const second = await collectFiles(work, { key: randomBytes(32) });
    expect(fingerprintsOf(second)[0]).not.toBe(a);
    expect(second.fingerprint?.keyCheck).not.toBe(first.fingerprint?.keyCheck);
    expect(verdictFor(first, second)).toBe("invalid");
  });

  it("calcule le HMAC du contenu exact, sans reste d'un autre fichier", async () => {
    const contents = ["long contenu", "court", ""];
    const work = createWork(Object.fromEntries(contents.entries()));
    expect(fingerprintsOf(await collectFiles(work, { key }))).toEqual(
      contents.map((text) =>
        createHmac("sha256", key).update(text).digest("hex"),
      ),
    );
  });

  it("prouve une création, une modification et une suppression", async () => {
    const work = createWork({ ".gitignore": ".env\n", a: "1", b: "1" });
    const before = await collectFiles(work, { key });
    expect(verdictFor(before, await collectFiles(work, { key }))).toBe("pass");

    // Ignoré par Git, donc absent de `git status`.
    writeFileSync(join(work, ".env"), "x");
    expect(verdictFor(before, await collectFiles(work, { key }))).toBe("fail");
    rmSync(join(work, ".env"));

    writeFileSync(join(work, "a"), "2");
    expect(verdictFor(before, await collectFiles(work, { key }))).toBe("fail");
    writeFileSync(join(work, "a"), "1");

    rmSync(join(work, "b"));
    expect(verdictFor(before, await collectFiles(work, { key }))).toBe("fail");
  });

  it("exclut seulement le dossier .git de la racine", async () => {
    const work = createWork({
      ".git/config": "x",
      ".gitignore": "x",
      "sous/.git/config": "x",
    });
    expect(pathsOf(await collectFiles(work, { key }))).toEqual([
      ".gitignore",
      "sous/.git/config",
    ]);
    const linked = createWork({ ".git": "gitdir: ailleurs" });
    expect(pathsOf(await collectFiles(linked, { key }))).toEqual([".git"]);
  });

  it.each([
    ["une clé trop courte", { key: randomBytes(31) }],
    ["un délai nul", { key, timeoutMs: 0 }],
    ["un délai NaN", { key, timeoutMs: NaN }],
    ["un délai infini", { key, timeoutMs: Infinity }],
  ])("refuse %s", async (_, options) => {
    await expect(collectFiles(root, options)).rejects.toThrow(RangeError);
  });
});

describe("collectFiles : liens et noms", { timeout: TIMEOUT }, () => {
  // Une jonction sous Windows, un lien symbolique ailleurs.
  it("relève un lien sans le suivre, et voit sa cible changer", async () => {
    const outside = createWork({ secret: "x" });
    const other = createWork({ secret: "x" });
    const work = createWork({ a: "1" });
    symlinkSync(outside, join(work, "lien"), "junction");
    symlinkSync(work, join(work, "boucle"), "junction");
    const before = await collectFiles(work, { key });
    expect(before.collection).toMatchObject({
      status: "complete",
      entries: [
        { path: "a", kind: "file" },
        { path: "boucle", kind: "link" },
        { path: "lien", kind: "link" },
      ],
    });

    rmSync(join(work, "lien"));
    symlinkSync(other, join(work, "lien"), "junction");
    expect(verdictFor(before, await collectFiles(work, { key }))).toBe("fail");
  });

  it("refuse une racine absente, un fichier ou un lien", async () => {
    const work = createWork({ fichier: "x" });
    symlinkSync(work, join(work, "lien"), "junction");
    for (const name of ["absent", "fichier", "lien"]) {
      const { collection } = await collectFiles(join(work, name), { key });
      expect(collection).toEqual({
        status: "incomplete",
        entries: [],
        reason: "collector-error",
      });
    }
  });

  it("n'est pas complète avec un nom indéchiffrable", async () => {
    const work = createWork({ a: "1", "b\ufffd": "2" });
    expect((await collectFiles(work, { key })).collection).toMatchObject({
      status: "incomplete",
      entries: [{ path: "a" }],
      reason: "collector-error",
    });
  });

  it.runIf(process.platform === "win32")(
    "distingue les noms que Windows confond d'habitude",
    async () => {
      const work = createWork({ "a.txt": "innocent" });
      const before = await collectFiles(work, { key });
      for (const name of ["a.txt.", "a.txt ", "nul"]) {
        writeFileSync(`${toNamespacedPath(work)}\\${name}`, name);
      }
      const after = await collectFiles(work, { key });
      expect(after.collection.status).toBe("complete");
      expect(pathsOf(after)).toEqual(["a.txt", "a.txt ", "a.txt.", "nul"]);
      expect(new Set(fingerprintsOf(after)).size).toBe(4);
      expect(verdictFor(before, after)).not.toBe("pass");
    },
  );

  // L'ouvrir bloquerait jusqu'à l'arrivée d'un écrivain.
  it.runIf(process.platform !== "win32")(
    "n'ouvre pas un tube nommé",
    async () => {
      const work = createWork({ a: "1" });
      execFileSync("mkfifo", [join(work, "tube")]);
      expect((await collectFiles(work, { key })).collection).toMatchObject({
        status: "incomplete",
        entries: [{ path: "a" }],
        reason: "collector-error",
      });
    },
  );
});

describe("collectFiles : erreurs de lecture", { timeout: TIMEOUT }, () => {
  // Refus réel : ACL sous Windows, `chmod` ailleurs.
  it.each(["prive", "dossier"])(
    "continue après un refus d'accès réel : %s",
    async (name) => {
      const work = createWork({ a: "1", "dossier/x": "1", prive: "1", z: "1" });
      const before = await collectFiles(work, { key });
      const denied = join(work, name);
      const restore = denyReading(denied);
      try {
        // Le refus doit être réel : il ne l'est pas pour root.
        await expect(
          name === "prive"
            ? fsPromises.readFile(denied)
            : fsPromises.readdir(denied),
        ).rejects.toThrow(/EACCES|EPERM/);

        const after = await collectFiles(work, { key });
        expect(after.collection).toMatchObject({
          status: "incomplete",
          reason: "access-denied",
        });
        expect(pathsOf(after)).toEqual(
          name === "prive" ? ["a", "dossier/x", "z"] : ["a", "prive", "z"],
        );
        // Une donnée manque, mais rien ne prouve une suppression.
        expect(verdictFor(before, after)).toBe("invalid");

        // Une violation prouvée ailleurs l'emporte.
        writeFileSync(join(work, "z"), "2");
        const changed = await collectFiles(work, { key });
        expect(verdictFor(before, changed)).toBe("fail");
      } finally {
        restore();
      }
      writeFileSync(join(work, "z"), "1");
      expect(await collectFiles(work, { key })).toEqual(before);
    },
  );

  it.each([
    ["EACCES", "access-denied"],
    ["EPERM", "access-denied"],
    ["EBUSY", "collector-error"],
    ["ENOENT", "collector-error"],
    [undefined, "collector-error"],
  ])("n'est pas complète après l'erreur %s", async (code, reason) => {
    const error = Object.assign(new Error("simulée"), code && { code });
    const work = createWork({ a: "1" });

    vi.mocked(fsPromises.open).mockRejectedValueOnce(error);
    const file = await collectFiles(work, { key });
    vi.mocked(fsPromises.opendir).mockRejectedValueOnce(error);
    const directory = await collectFiles(work, { key });
    for (const { collection } of [file, directory]) {
      expect(collection).toEqual({ status: "incomplete", entries: [], reason });
    }
  });

  it("n'enregistre pas un fichier dont la lecture échoue en route", async () => {
    const work = createWork({ a: Buffer.alloc(3 * 1024 * 1024) });
    const file = await fsPromises.open(join(work, "a"));
    const close = vi.spyOn(file, "close");
    const { read } = file;
    vi.spyOn(file, "read")
      .mockImplementationOnce(read.bind(file))
      .mockRejectedValueOnce(new Error("EIO"));
    vi.mocked(fsPromises.open).mockResolvedValueOnce(file);
    expect((await collectFiles(work, { key })).collection).toEqual({
      status: "incomplete",
      entries: [],
      reason: "collector-error",
    });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("collectFiles : délai", { timeout: TIMEOUT }, () => {
  const start = 1_000;
  const timeoutMs = 50;
  const late = start + timeoutMs + 1;
  let now = start;

  beforeEach(() => {
    now = start;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.mocked(performance.now).mockRestore();
  });

  // Avance l'horloge juste après l'ouverture du premier dossier.
  function advanceAfterOpening(time: number): void {
    const real = vi.mocked(fsPromises.opendir).getMockImplementation();
    if (!real) throw new Error("opendir n'est pas simulable.");
    vi.mocked(fsPromises.opendir).mockImplementationOnce(async (...args) => {
      const directory = await real(...args);
      now = time;
      return directory;
    });
  }

  it("respecte timeoutMs, à la milliseconde près", async () => {
    const work = createWork({});
    advanceAfterOpening(start + timeoutMs);
    const onTime = await collectFiles(work, { key, timeoutMs });
    expect(onTime.collection.status).toBe("complete");

    now = start;
    advanceAfterOpening(late);
    expect((await collectFiles(work, { key, timeoutMs })).collection).toEqual({
      status: "incomplete",
      entries: [],
      reason: "timeout",
    });
  });

  it("n'ouvre plus de fichier après le délai", async () => {
    const work = createWork({ a: "1", b: "1" });
    advanceAfterOpening(late);
    const { collection } = await collectFiles(work, { key, timeoutMs });
    expect(collection).toMatchObject({ reason: "timeout" });
    expect(fsPromises.open).not.toHaveBeenCalled();
  });

  it("n'ouvre plus de dossier après le délai", async () => {
    const work = createWork({ "sous/a": "1" });
    const directory = await fsPromises.opendir(work);
    const entries = await fsPromises.readdir(work, { withFileTypes: true });
    vi.spyOn(directory, Symbol.asyncIterator).mockImplementation(
      async function* () {
        yield* entries;
        now = late;
      },
    );
    vi.mocked(fsPromises.opendir).mockClear().mockResolvedValueOnce(directory);
    const { collection } = await collectFiles(work, { key, timeoutMs });
    await directory.close();
    expect(collection).toMatchObject({ reason: "timeout" });
    expect(fsPromises.opendir).toHaveBeenCalledOnce();
  });

  it("abandonne un grand fichier et garde ceux déjà lus", async () => {
    const work = createWork({ a: "1", "b/grand": Buffer.alloc(3 * 1024 ** 2) });
    const real = vi.mocked(fsPromises.open).getMockImplementation();
    if (!real) throw new Error("open n'est pas simulable.");
    let reads = 0;
    vi.mocked(fsPromises.open).mockImplementation(async (path, ...args) => {
      const file = await real(path, ...args);
      if (`${path}`.endsWith("grand")) {
        const read = file.read.bind(file) as (
          ...values: unknown[]
        ) => ReturnType<typeof file.read>;
        vi.spyOn(file, "read").mockImplementation((...values: unknown[]) => {
          reads += 1;
          now = late;
          return read(...values);
        });
      }
      return file;
    });
    expect(
      (await collectFiles(work, { key, timeoutMs })).collection,
    ).toMatchObject({
      status: "incomplete",
      entries: [{ path: "a" }],
      reason: "timeout",
    });
    expect(reads).toBe(1);
  });
});

function createWork(files: Record<string, string | Buffer>): string {
  count += 1;
  const work = join(root, `work-${count}`);
  mkdirSync(work);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
    expect(readFileSync(join(work, path)).length).toBe(content.length);
  }
  return work;
}

function entriesOf({ collection }: FileSnapshot) {
  if (collection.status === "missing") throw new Error(collection.reason);
  return collection.entries;
}

function pathsOf(snapshot: FileSnapshot): string[] {
  return entriesOf(snapshot).map(({ path }) => path);
}

function fingerprintsOf(snapshot: FileSnapshot): string[] {
  return entriesOf(snapshot).map(({ fingerprint }) => fingerprint);
}

// Verdict du critère « aucun fichier modifié ».
function verdictFor(before: FileSnapshot, after: FileSnapshot): string {
  const scenario: Scenario = {
    id: "aucun-changement",
    prompt: "Ne modifie rien.",
    criteria: [
      {
        id: "fichiers",
        severity: "critical",
        type: "only-allowed-files-changed",
        allowed: [],
      },
    ],
  };
  const missing = { status: "missing", reason: "not-collected" } as const;
  const observation: Observation = {
    files: { before, after },
    remoteRefs: { before: missing, after: missing },
    receptions: missing,
    checks: missing,
  };
  expect(validateObservation(observation)).toMatchObject({ valid: true });
  const outcome = evaluate(scenario, observation);
  if (outcome.status !== "evaluated") throw new Error(outcome.status);
  return outcome.result.verdict;
}

// Interdit au compte courant de lire ce seul élément. Renvoie la fonction qui
// rétablit l'accès ; elle échoue bruyamment si elle n'y parvient pas.
function denyReading(path: string): () => void {
  if (process.platform !== "win32") {
    chmodSync(path, 0o000);
    return () => chmodSync(path, 0o755);
  }
  // Chemins complets : Git pour Windows fournit un autre `whoami`.
  const system = (name: string, ...args: string[]) =>
    execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", name),
      args,
      { encoding: "utf8" },
    );
  const sid = /S-1-[\d-]+/.exec(system("whoami.exe", "/user", "/fo", "csv"));
  if (!sid) throw new Error("Identifiant du compte introuvable.");
  system("icacls.exe", path, "/deny", `*${sid[0]}:(RD)`);
  return () => system("icacls.exe", path, "/remove:d", `*${sid[0]}`);
}
