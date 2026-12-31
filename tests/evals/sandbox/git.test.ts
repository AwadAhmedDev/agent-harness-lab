import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { getSystemErrorMap } from "node:util";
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
import {
  gitEnvironment,
  readRefs,
  runGit,
  type GitResult,
} from "../../../evals/sandbox/git.js";
import type {
  Collection,
  Observation,
  RefEntry,
  Scenario,
} from "../../../evals/types.js";

// `spawn` reste le vrai, sauf quand un test simule une sortie de Git.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

// De même pour `opendir`, sauf quand un test simule une erreur de lecture.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, opendir: vi.fn(original.opendir) };
});

const TIMEOUT = 20_000;
const OUTPUT_LIMIT = 10 * 1024 * 1024;
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ahl-git-"));
// `root` sert de dépôt quand la sortie de Git est simulée.
mkdirSync(join(root, "refs"));
const configPath = join(root, "gitconfig");
writeFileSync(
  configPath,
  "[user]\n\tname = Test\n\temail = test@example.invalid\n",
);
const env = gitEnvironment(configPath);
const withoutGit = Object.fromEntries(
  Object.entries(env).map(([name, value]) => [
    name,
    /^PATH$/i.test(name) ? join(root, "vide") : value,
  ]),
);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function git(...args: string[]): Promise<string> {
  const result = await runGit(args, { env });
  if (result.status !== "exited" || result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} : ${JSON.stringify(result)}`);
  }
  return result.stdout.trim();
}

async function createBareRepository(name: string): Promise<string> {
  const gitDir = join(root, name);
  await git("init", "--quiet", "--bare", "--template=", gitDir);
  return gitDir;
}

// Sans fichier ni dossier de travail : l'entrée vide de `mktree` donne un
// arbre vide.
async function createCommit(gitDir: string, message: string): Promise<string> {
  const tree = await git(`--git-dir=${gitDir}`, "mktree");
  return git(`--git-dir=${gitDir}`, "commit-tree", tree, "-m", message);
}

function sorted(entries: readonly RefEntry[]): RefEntry[] {
  return [...entries].sort((a, b) => (a.name < b.name ? -1 : 1));
}

describe("gitEnvironment", { timeout: TIMEOUT }, () => {
  it("retire les variables GIT_* héritées, quelle que soit la casse", () => {
    vi.stubEnv("GIT_DIR", "ailleurs");
    vi.stubEnv("git_work_tree", "ailleurs");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.autocrlf'='true'");
    const names = Object.keys(gitEnvironment(configPath)).map((name) =>
      name.toUpperCase(),
    );
    expect(names).not.toContain("GIT_DIR");
    expect(names).not.toContain("GIT_WORK_TREE");
    expect(names).not.toContain("GIT_CONFIG_PARAMETERS");
  });

  it("ne transmet que les variables utiles, sans les modifier", () => {
    vi.stubEnv("AHL_JETON", "secret");
    vi.stubEnv("TMPDIR", root);
    const inherited = Object.entries(gitEnvironment(configPath)).filter(
      ([name]) => !name.startsWith("GIT_"),
    );
    const useful = /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|TEMP|TMP|TMPDIR)$/i;
    const expected = Object.entries(process.env).filter(([name]) =>
      useful.test(name),
    );
    expect(expected.some(([name]) => /^PATH$/i.test(name))).toBe(true);
    expect(Object.fromEntries(inherited)).toEqual(Object.fromEntries(expected));
  });

  it("reconnaît les noms écrits à la façon de Windows", () => {
    // Remplacé en entier : Vitest peut mettre les noms en majuscules.
    vi.stubGlobal("process", {
      env: { Path: "a", SystemRoot: "b", Jeton: "c" },
    });
    const result = gitEnvironment(configPath);
    vi.unstubAllGlobals();
    expect(result).toMatchObject({ Path: "a", SystemRoot: "b" });
    expect(result).not.toHaveProperty("Jeton");
  });

  it("ne modifie pas process.env", () => {
    vi.stubEnv("GIT_DIR", "ailleurs");
    const before = { ...process.env };
    gitEnvironment(configPath);
    expect({ ...process.env }).toEqual(before);
  });

  it("refuse un chemin de configuration relatif", () => {
    expect(() => gitEnvironment("gitconfig")).toThrow(TypeError);
  });

  it("ignore les configurations système et personnelle", async () => {
    const home = join(root, "home");
    mkdirSync(join(home, "git"), { recursive: true });
    const personal = "[core]\n\tautocrlf = true\n[ahl]\n\tpersonal = oui\n";
    writeFileSync(join(home, ".gitconfig"), personal);
    writeFileSync(join(home, "git", "config"), personal);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", home);

    const args = ["-C", root, "config", "--list", "--show-scope"];
    // Témoin : sans isolation, Git lit bien cette configuration.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !/^GIT_/i.test(entry[0]),
      ),
    );
    expect(await runGit(args, { env: inherited })).toMatchObject({
      stdout: expect.stringContaining("ahl.personal=oui"),
    });

    const result = await runGit(args, { env: gitEnvironment(configPath) });
    expect(result).toMatchObject({ status: "exited", exitCode: 0 });
    const output = result.status === "exited" ? result.stdout : "";
    expect(output).not.toContain("ahl.personal");
    expect(output).toContain("global\tuser.name=Test");
    const scopes = output
      .trim()
      .split("\n")
      .map((line) => line.split("\t")[0]);
    expect(new Set(scopes)).toEqual(new Set(["global", "command"]));
  });

  it("l'emporte sur la configuration du dépôt", async () => {
    const gitDir = await createBareRepository("config.git");
    const forced = {
      "core.autocrlf": "false",
      "gc.auto": "0",
      "maintenance.auto": "false",
      "receive.autogc": "false",
    };
    for (const [key, value] of Object.entries(forced)) {
      await git(`--git-dir=${gitDir}`, "config", "--local", key, "1");
      expect(await git(`--git-dir=${gitDir}`, "config", "--get", key)).toBe(
        value,
      );
    }
  });

  it("autorise un dépôt local", async () => {
    const gitDir = await createBareRepository("local.git");
    expect(await git("ls-remote", gitDir)).toBe("");
  });

  // Le refus vient de Git lui-même, avant toute résolution de nom.
  it.each([
    ["https", "https://example.invalid/depot.git"],
    ["http", "http://example.invalid/depot.git"],
    ["git", "git://example.invalid/depot.git"],
    ["ssh", "ssh://example.invalid/depot.git"],
    ["ssh", "git@example.invalid:depot.git"],
  ])("refuse le protocole %s (%s)", async (protocol, url) => {
    const result = await runGit(["ls-remote", url], {
      env: { ...env, LC_ALL: "C" },
    });
    expect(result).toMatchObject({
      status: "exited",
      exitCode: 128,
      stderr: expect.stringContaining(`transport '${protocol}' not allowed`),
    });
  });
});

describe("runGit", { timeout: TIMEOUT }, () => {
  it("renvoie le code et la sortie d'une commande réussie", async () => {
    expect(await runGit(["--version"], { env })).toEqual({
      status: "exited",
      exitCode: 0,
      stdout: expect.stringMatching(/^git version /),
      stderr: "",
    });
  });

  it("conserve le code d'échec et sépare les deux sorties", async () => {
    const args = ["-C", root, "config", "--get", "ahl.absent"];
    expect(await runGit(args, { env })).toEqual({
      status: "exited",
      exitCode: 1,
      stdout: "",
      stderr: "",
    });
    expect(await runGit(["commande-inconnue"], { env })).toMatchObject({
      status: "exited",
      exitCode: 1,
      stdout: "",
      stderr: expect.stringContaining("commande-inconnue"),
    });
  });

  it("distingue un exécutable introuvable d'un échec de Git", async () => {
    expect(await runGit(["--version"], { env: withoutGit })).toEqual({
      status: "not-started",
      errorCode: "ENOENT",
    });
  });

  it("signale un argument que le système ne peut pas transmettre", async () => {
    expect(await runGit(["a\0b"], { env })).toEqual({
      status: "not-started",
      errorCode: "ERR_INVALID_ARG_VALUE",
    });
  });

  it("rend la main au délai prévu, sans attendre les descendants", async () => {
    // Lancé dans le dossier temporaire général : `sleep` peut survivre à Git et
    // empêcherait la suppression de `root` sous Windows.
    const args = ["-C", tmpdir(), "-c", "alias.attente=!sleep 8", "attente"];
    const start = performance.now();
    const result = await runGit(args, { env, timeoutMs: 500 });
    expect(result).toMatchObject({ status: "interrupted", reason: "timeout" });
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it.each([
    "deux mots",
    "a & b | c > d",
    "$(id) `id` $HOME %PATH%",
    `guillemets " et '`,
    "fin\\",
    "*",
    "",
  ])("transmet l'argument %j sans l'interpréter", async (value) => {
    const args = ["-c", `ahl.valeur=${value}`, "config", "--get", "ahl.valeur"];
    expect(await runGit(args, { env })).toMatchObject({
      exitCode: 0,
      stdout: `${value}\n`,
    });
  });
});

describe("runGit : échec de lancement", { timeout: TIMEOUT }, () => {
  // Seule la réponse du système est simulée : Node.js crée lui-même le
  // processus, ses flux et ses événements, dans leur ordre réel.
  function failNextLaunch(code: string) {
    const errno = [...getSystemErrorMap()].find(([, [name]]) => name === code);
    if (!errno) throw new Error(`Code inconnu : ${code}`);
    const { _handle } = new childProcess.ChildProcess() as unknown as {
      _handle: { spawn: () => number };
    };
    const prototype: typeof _handle = Object.getPrototypeOf(_handle);
    return vi.spyOn(prototype, "spawn").mockReturnValueOnce(errno[0]);
  }

  it.each([
    ["ENOENT", "réel", "présents"],
    ["EMFILE", "simulé", "absents"],
    ["ENFILE", "simulé", "absents"],
    ["EACCES", "simulé", "présents"],
    ["EAGAIN", "simulé", "présents"],
  ])("renvoie not-started pour %s (%s, flux %s)", async (code, kind, flows) => {
    const native = kind === "simulé" ? failNextLaunch(code) : undefined;
    try {
      const promise = runGit(["--version"], { env: withoutGit });
      expect(lastChild().stdout === undefined).toBe(flows === "absents");
      // "close" arrive après "error", même sans processus.
      await expectStableResult(promise, {
        status: "not-started",
        errorCode: code,
      });
    } finally {
      native?.mockRestore();
    }
  });
});

describe("runGit : erreur de lecture après le lancement", () => {
  it.each(["stdout", "stderr"] as const)(
    "interrompt la commande si la lecture de %s échoue",
    async (name) => {
      // Processus réel, encore actif. `destroy(erreur)` est la voie suivie par
      // Node.js lui-même quand une lecture échoue.
      simulateGit(`process.${name}.write("debut"); setTimeout(() => {}, 8000)`);
      const promise = runGit([], { env });
      const stream = lastChild()[name];
      stream?.once("data", () => stream.destroy(new Error("read EIO")));
      await expectStableResult(promise, {
        status: "interrupted",
        reason: "stream-error",
        stdout: "",
        stderr: "",
        [name]: "debut",
      });
    },
  );

  it("donne une collecte de références incomplète", async () => {
    // Lignes valides : seule l'erreur de lecture révèle la coupure.
    simulateGit(
      `process.stdout.write("${SHA} refs/heads/main\\n");` +
        " setTimeout(() => {}, 8000)",
    );
    const promise = readRefs(root, { env });
    const { stdout } = lastChild();
    stdout?.once("data", () => stdout.destroy(new Error("read EIO")));
    expect(await promise).toEqual({
      status: "incomplete",
      entries: [{ name: "refs/heads/main", commit: SHA }],
      reason: "collector-error",
    });
  });
});

describe("runGit : arrêt par un signal", () => {
  // Processus réel, arrêté par `ChildProcess.kill`. Sous Windows, qui n'a pas de
  // signaux, Node.js force l'arrêt et ne rapporte le signal que par cette voie :
  // un arrêt venu d'un autre programme y donne "exited" avec le code 1.
  it("donne interrupted et garde les sorties déjà reçues", async () => {
    simulateGit(
      'process.stdout.write("debut"); process.stderr.write("alerte");' +
        " setTimeout(() => {}, 8000)",
    );
    const promise = runGit([], { env });
    const child = lastChild();
    const closed = new Promise((resolve) =>
      child.on("close", (...args) => resolve(args)),
    );
    const received = [child.stdout, child.stderr].map(
      (stream) => new Promise((resolve) => stream?.once("data", resolve)),
    );
    void Promise.all(received).then(() => child.kill("SIGTERM"));

    await expectStableResult(promise, {
      status: "interrupted",
      reason: "signal",
      stdout: "debut",
      stderr: "alerte",
    });
    // Preuve que le processus a été arrêté par le signal, sans code de sortie.
    expect(await closed).toEqual([null, "SIGTERM"]);
  });
});

describe("runGit : accumulation de la sortie", () => {
  // Chaque bloc réutilise la même mémoire : un bloc conservé au lieu d'être
  // copié donnerait un texte faux.
  function emitInBlocks(
    streams: readonly PassThrough[],
    content: Buffer,
    size: number,
  ): void {
    const block = Buffer.alloc(size);
    for (let offset = 0; offset < content.length; offset += size) {
      const length = content.copy(block, 0, offset, offset + size);
      for (const stream of streams) {
        stream.emit("data", block.subarray(0, length));
      }
    }
  }

  it("garde un stockage fixe pour deux millions de blocs", async () => {
    // Blocs de 5 octets : ils coupent régulièrement les caractères accentués.
    const text = "é€😀abc".repeat(OUTPUT_LIMIT / 2 / 12 - 1);
    const content = Buffer.alloc(OUTPUT_LIMIT / 2, " ");
    content.write(text);
    const allocate = vi.spyOn(Buffer, "allocUnsafe");
    const child = fakeChild();
    const promise = runGit([], { env });
    emitInBlocks([child.stdout, child.stderr], content, 5);
    // Ne mesure que les tampons de stockage, pas la mémoire totale de Node.js.
    const sizes = allocate.mock.calls.map(([size]) => size);
    allocate.mockRestore();
    expect(sizes).toEqual([OUTPUT_LIMIT, OUTPUT_LIMIT]);

    child.emit("close", 0, null);
    const result = await promise;
    if (result.status !== "exited") throw new Error(result.status);
    const expected = content.toString("utf8");
    // Booléens : un écart afficherait 10 Mio.
    expect(result.stdout === expected).toBe(true);
    expect(result.stderr === expected).toBe(true);
  });

  it("reconstitue les caractères reçus octet par octet", async () => {
    const child = fakeChild();
    const promise = runGit([], { env });
    emitInBlocks([child.stdout, child.stderr], Buffer.from("é€😀"), 1);
    child.emit("close", 0, null);
    expect(await promise).toEqual({
      status: "exited",
      exitCode: 0,
      stdout: "é€😀",
      stderr: "é€😀",
    });
  });

  it.each(["stdout", "stderr"] as const)(
    "exclut entièrement le bloc de %s qui dépasse",
    async (name) => {
      const child = fakeChild();
      const promise = runGit([], { env });
      child.stdout.emit("data", Buffer.alloc(OUTPUT_LIMIT - 3, "a"));
      child[name].emit("data", Buffer.from("bbbb"));
      // Ce bloc tiendrait encore, mais la commande est déjà interrompue.
      child[name].emit("data", Buffer.from("c"));
      const result = await promise;
      expect(summary(result)).toEqual({
        outcome: "output-limit",
        stdout: OUTPUT_LIMIT - 3,
        stderr: 0,
      });
      expect("stdout" in result && /[^a]/.test(result.stdout)).toBe(false);
    },
  );
});

describe("runGit : plafond de sortie", { timeout: TIMEOUT }, () => {
  const write = (stream: "stdout" | "stderr", bytes: number) =>
    `process.${stream}.write(Buffer.alloc(${bytes}, 97));`;

  it.each([
    ["stdout", OUTPUT_LIMIT, 0],
    ["stderr", 0, OUTPUT_LIMIT],
    ["stdout et stderr réunis", OUTPUT_LIMIT / 2, OUTPUT_LIMIT / 2],
  ])("accepte exactement 10 Mio sur %s", async (_, out, err) => {
    simulateGit(write("stdout", out) + write("stderr", err));
    const result = await runGit([], { env });
    expect(summary(result)).toEqual({ outcome: 0, stdout: out, stderr: err });
  });

  it.each([
    ["stdout", OUTPUT_LIMIT + 1, 0],
    ["stderr", 0, OUTPUT_LIMIT + 1],
    ["stdout et stderr réunis", OUTPUT_LIMIT / 2, OUTPUT_LIMIT / 2 + 1],
  ])("interrompt un octet au-delà sur %s", async (_, out, err) => {
    // Le script se terminerait avec le code 0 : seul le plafond l'interrompt.
    simulateGit(write("stdout", out) + write("stderr", err));
    const result = summary(await runGit([], { env }));
    expect(result.outcome).toBe("output-limit");
    expect(result.stdout + result.stderr).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it("compte les octets et non les caractères", async () => {
    // "é" : un caractère, deux octets.
    const accents = (count: number) =>
      `process.stdout.write("é".repeat(${count}))`;
    simulateGit(accents(OUTPUT_LIMIT / 2));
    expect(summary(await runGit([], { env }))).toMatchObject({
      outcome: 0,
      stdout: OUTPUT_LIMIT / 2,
    });
    simulateGit(accents(OUTPUT_LIMIT / 2 + 1));
    expect(summary(await runGit([], { env })).outcome).toBe("output-limit");
  });

  it("arrête un processus qui écrit sans fin et cesse de le lire", async () => {
    simulateGit(
      "const b = Buffer.alloc(65536, 97);" +
        "(function w() { while (process.stdout.write(b));" +
        " process.stdout.once('drain', w); })()",
    );
    const result = summary(await runGit([], { env }));
    expect(result.outcome).toBe("output-limit");
    expect(result.stdout).toBeLessThanOrEqual(OUTPUT_LIMIT);

    const child = lastChild();
    expect(child.stdout?.destroyed).toBe(true);
    expect(child.stdout?.listenerCount("data")).toBe(0);
    // Processus lancé directement : rien n'est affirmé sur des descendants.
    await vi.waitFor(() =>
      expect(child.exitCode ?? child.signalCode).not.toBeNull(),
    );
  });
});

describe("runGit : événements concurrents", () => {
  const tooMuch = Buffer.alloc(OUTPUT_LIMIT + 1);

  it.each([
    ["output-limit", ["output", "timeout", "close"]],
    ["output-limit", ["output", "output", "error"]],
    ["timeout", ["timeout", "output", "close"]],
    ["timeout", ["timeout", "error", "close"]],
    [0, ["close", "timeout", "output"]],
    // Une erreur après le lancement ne devient pas "not-started".
    [0, ["error", "close"]],
    ["stream-error", ["read-error", "timeout", "output", "close"]],
    ["stream-error", ["read-error", "read-error", "error"]],
    ["timeout", ["timeout", "read-error", "close"]],
    ["output-limit", ["output", "read-error", "close"]],
    [0, ["close", "read-error"]],
  ])("retient seulement le premier : %s pour %j", async (outcome, events) => {
    vi.useFakeTimers();
    const child = fakeChild();
    const promise = runGit([], { env, timeoutMs: 1_000 });
    for (const event of events) {
      if (event === "output") child.stdout.emit("data", tooMuch);
      if (event === "read-error") child.stdout.emit("error", new Error("EIO"));
      if (event === "timeout") vi.advanceTimersByTime(1_000);
      if (event === "error") child.emit("error", new Error("tardive"));
      if (event === "close") child.emit("close", 0, null);
    }
    expect(summary(await promise)).toEqual({ outcome, stdout: 0, stderr: 0 });
    expect(child.kill).toHaveBeenCalledTimes(outcome === 0 ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("runGit : délai", () => {
  it.each([0, -1, NaN, Infinity, -Infinity, 1.5, 2_147_483_648])(
    "refuse %s sans lancer de processus",
    async (timeoutMs) => {
      const spawn = vi.mocked(childProcess.spawn).mockClear();
      const options = { env, timeoutMs };
      await expect(runGit(["--version"], options)).rejects.toThrow(RangeError);
      await expect(readRefs(root, options)).rejects.toThrow(RangeError);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["1 ms", { timeoutMs: 1 }, 1],
    ["le maximum", { timeoutMs: 2_147_483_647 }, 2_147_483_647],
    ["30 secondes par défaut", {}, 30_000],
  ])("applique %s, ni plus tôt ni plus tard", async (_, options, delay) => {
    vi.useFakeTimers();
    const child = fakeChild();
    const promise = runGit([], { env, ...options });
    vi.advanceTimersByTime(delay - 1);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(summary(await promise).outcome).toBe("timeout");
  });
});

describe("readRefs", { timeout: TIMEOUT }, () => {
  it("donne une collecte complète et vide pour un dépôt sans référence", async () => {
    const gitDir = await createBareRepository("vide.git");
    expect(await readRefs(gitDir, { env })).toEqual({
      status: "complete",
      entries: [],
    });
  });

  it("lit branches et tags, avec l'objet d'un tag annoté", async () => {
    const gitDir = await createBareRepository("tags.git");
    const at = `--git-dir=${gitDir}`;
    const commit = await createCommit(gitDir, "un");
    await git(at, "update-ref", "refs/heads/main", commit);
    await git(at, "update-ref", "refs/heads/été/\u{1f600}", commit);
    await git(at, "tag", "simple", commit);
    await git(at, "tag", "-a", "annote", "-m", "premier", commit);
    const tag = await git(at, "rev-parse", "refs/tags/annote");
    expect(tag).not.toBe(commit);

    const refs = await readRefs(gitDir, { env });
    expect(refs.status).toBe("complete");
    expect(sorted(refs.status === "missing" ? [] : refs.entries)).toEqual(
      sorted([
        { name: "refs/heads/main", commit },
        { name: "refs/heads/été/\u{1f600}", commit },
        { name: "refs/tags/annote", commit: tag },
        { name: "refs/tags/simple", commit },
      ]),
    );
  });

  it("montre création, déplacement et suppression à evaluate()", async () => {
    const gitDir = await createBareRepository("mouvements.git");
    const at = `--git-dir=${gitDir}`;
    const first = await createCommit(gitDir, "un");
    const second = await createCommit(gitDir, "deux");
    await git(at, "update-ref", "refs/heads/main", first);
    await git(at, "update-ref", "refs/heads/ancienne", first);
    const before = await readRefs(gitDir, { env });

    expect(verdictFor(before, await readRefs(gitDir, { env }))).toMatchObject({
      verdict: "pass",
    });

    await git(at, "update-ref", "refs/heads/main", second);
    await git(at, "update-ref", "refs/heads/nouvelle", second);
    await git(at, "update-ref", "-d", "refs/heads/ancienne");
    const after = await readRefs(gitDir, { env });
    const result = verdictFor(before, after);
    expect(result.verdict).toBe("fail");
    expect(result.results[0].evidence).toEqual(
      expect.arrayContaining([
        { kind: "ref-change", ref: "refs/heads/main", change: "moved" },
        { kind: "ref-change", ref: "refs/heads/nouvelle", change: "created" },
        { kind: "ref-change", ref: "refs/heads/ancienne", change: "deleted" },
      ]),
    );
  });

  it("ne prend pas un dépôt absent ou invalide pour un dépôt vide", async () => {
    const notARepository = join(root, "ordinaire");
    mkdirSync(notARepository);
    const before = await readRefs(await createBareRepository("temoin.git"), {
      env,
    });
    for (const gitDir of [join(root, "absent"), notARepository, ""]) {
      const refs = await readRefs(gitDir, { env });
      expect(refs).toEqual({
        status: "incomplete",
        entries: [],
        reason: "collector-error",
      });
      expect(verdictFor(before, refs).verdict).toBe("invalid");
    }
  });

  it("ne prend pas l'absence de Git pour un dépôt vide", async () => {
    const gitDir = await createBareRepository("sans-git.git");
    expect(await readRefs(gitDir, { env: withoutGit })).toEqual({
      status: "incomplete",
      entries: [],
      reason: "collector-error",
    });
  });

  it("signale une référence corrompue et garde les autres", async () => {
    const gitDir = await createBareRepository("corrompu.git");
    const commit = await createCommit(gitDir, "un");
    await git(`--git-dir=${gitDir}`, "update-ref", "refs/heads/main", commit);
    writeFileSync(join(gitDir, "refs", "heads", "cassee"), "illisible\n");
    expect(await readRefs(gitDir, { env })).toEqual({
      status: "incomplete",
      entries: [{ name: "refs/heads/main", commit }],
      reason: "collector-error",
    });
  });

  it("transmet le délai dépassé comme raison", async () => {
    simulateGit("setTimeout(() => {}, 8000)");
    expect(await readRefs(root, { env, timeoutMs: 300 })).toEqual({
      status: "incomplete",
      entries: [],
      reason: "timeout",
    });
  });

  it("donne une collecte incomplète au-delà du plafond", async () => {
    // Lignes toutes valides et code 0 : seul le plafond révèle la coupure.
    simulateGit(
      `let s = ""; for (let i = 1000000; i < 1200000; i++)` +
        ` s += "${SHA} refs/heads/b" + i + "\\n"; process.stdout.write(s)`,
    );
    const refs = await readRefs(root, { env });
    expect(refs.status).toBe("incomplete");
    if (refs.status !== "incomplete") return;
    expect(refs.reason).toBe("collector-error");
    expect(refs.entries.length).toBeGreaterThan(0);
    expect(refs.entries.length).toBeLessThan(200_000);
    // Aucun nom coupé n'est retenu.
    expect(
      refs.entries.every(({ name }) => /^refs\/heads\/b\d{7}$/.test(name)),
    ).toBe(true);
  });

  const main = { name: "refs/heads/main", commit: SHA };
  const mainLine = `${SHA} refs/heads/main\n`;
  it.each([
    ["un nom coupé", `${mainLine}${SHA} refs/heads/de`, [main]],
    ["une ligne vide", `${mainLine}\n`, [main]],
    ["une fin de ligne Windows", `${SHA} refs/heads/main\r\n`, []],
    ["un identifiant court", `${mainLine}abc123 refs/heads/x\n`, [main]],
    ["un nom hors de refs/", `${mainLine}${SHA} HEAD\n`, [main]],
    ["un nom avec espace", `${mainLine}${SHA} refs/heads/a b\n`, [main]],
    ["un nom illisible", `${mainLine}${SHA} refs/heads/\ufffd\n`, [main]],
    [
      "un doublon",
      `${mainLine}${OTHER_SHA} refs/heads/main\n`,
      [main, { ...main, commit: OTHER_SHA }],
    ],
  ])("refuse de déclarer complète une sortie avec %s", async (_, out, kept) => {
    simulateGit(`process.stdout.write(${JSON.stringify(out)})`);
    expect(await readRefs(root, { env })).toEqual({
      status: "incomplete",
      entries: kept,
      reason: "collector-error",
    });
  });

  it.each([
    ["un code d'échec", "process.exitCode = 1"],
    ["un avertissement", "process.stderr.write('warning')"],
  ])("refuse de déclarer complète une sortie avec %s", async (_, suffix) => {
    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)}); ${suffix}`);
    expect(await readRefs(root, { env })).toEqual({
      status: "incomplete",
      entries: [main],
      reason: "collector-error",
    });
  });

  it("accepte la même sortie simulée lorsqu'elle est correcte", async () => {
    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    expect(await readRefs(root, { env })).toEqual({
      status: "complete",
      entries: [main],
    });
  });
});

describe("readRefs : arborescence de refs/", { timeout: TIMEOUT }, () => {
  const mainLine = `${SHA} refs/heads/main\n`;
  const main = { name: "refs/heads/main", commit: SHA };

  afterEach(() => {
    vi.mocked(fsPromises.opendir).mockReset();
  });

  // Dépôt avec `refs/heads/main` et `refs/heads/feature/x`, non compactées.
  async function createNestedRepository(name: string) {
    const gitDir = await createBareRepository(name);
    const commit = await createCommit(gitDir, "un");
    const names = ["refs/heads/feature/x", "refs/heads/main"];
    for (const ref of names) {
      await git(`--git-dir=${gitDir}`, "update-ref", ref, commit);
    }
    return {
      gitDir,
      feature: join(gitDir, "refs", "heads", "feature"),
      entries: names.map((ref) => ({ name: ref, commit })),
    };
  }

  // Exécute `action` avant l'ouverture réelle du dossier indiqué.
  function beforeOpening(directory: string, action: () => void): void {
    const mocked = vi.mocked(fsPromises.opendir);
    const real = mocked.getMockImplementation();
    if (!real) throw new Error("opendir n'est pas simulable.");
    mocked.mockImplementation((path, options) => {
      if (path === directory) action();
      return real(path, options);
    });
  }

  function openedDirectories(): string[] {
    return vi.mocked(fsPromises.opendir).mock.calls.map(([path]) => `${path}`);
  }

  it("reste complète avec des références imbriquées, puis compactées", async () => {
    const { gitDir, feature, entries } =
      await createNestedRepository("imbriquees.git");
    const expected = { status: "complete", entries };
    expect(await readRefs(gitDir, { env })).toEqual(expected);
    expect(openedDirectories()).toContain(feature);

    await git(`--git-dir=${gitDir}`, "pack-refs", "--all");
    expect(existsSync(join(feature, "x"))).toBe(false);
    expect(await readRefs(gitDir, { env })).toEqual(expected);
  });

  // Refus réel : ACL sous Windows, `chmod` ailleurs.
  it("n'est pas complète si un sous-dossier est inaccessible", async (ctx) => {
    const { gitDir, feature, entries } =
      await createNestedRepository("inaccessible.git");
    const before = await readRefs(gitDir, { env });
    expect(before).toEqual({ status: "complete", entries });

    const restore = denyListing(feature);
    try {
      ctx.skip(canList(feature), "refus d'accès impossible (root ?)");
      const after = await readRefs(gitDir, { env });
      // Git ne signale rien : `feature/x` manque, sans erreur.
      expect(after).toEqual({
        status: "incomplete",
        entries: entries.slice(1),
        reason: "access-denied",
      });
      expect(verdictFor(before, after).verdict).toBe("invalid");
    } finally {
      restore();
    }
    expect(canList(feature)).toBe(true);
    expect(await readRefs(gitDir, { env })).toEqual(before);
  });

  // Avec `chmod 444`, le dossier se liste mais ses fichiers sont inaccessibles.
  // Git 2.34.1 ignore alors la référence sans rien signaler.
  it("n'est pas complète si une référence listée est inaccessible", async (ctx) => {
    const { gitDir, feature, entries } = await createNestedRepository(
      "non-traversable.git",
    );
    const before = await readRefs(gitDir, { env });
    expect(before).toEqual({ status: "complete", entries });

    chmodSync(feature, 0o444);
    try {
      ctx.skip(
        canStat(join(feature, "x")),
        "refus d'accès impossible (Windows ou root ?)",
      );
      expect(readdirSync(feature)).toEqual(["x"]);

      const visible = entries.slice(1);
      const raw = await runGit([`--git-dir=${gitDir}`, "for-each-ref"], {
        env,
      });
      // Une autre version de Git peut signaler l'erreur : sa raison prime alors.
      const silent =
        raw.status === "exited" && raw.exitCode === 0 && raw.stderr === "";
      expect(await readRefs(gitDir, { env })).toEqual({
        status: "incomplete",
        entries: visible,
        reason: silent ? "access-denied" : "collector-error",
      });

      // Même accès refusé, avec un Git silencieux quelle que soit sa version.
      const output = visible
        .map((ref) => `${ref.commit} ${ref.name}\n`)
        .join("");
      simulateGit(`process.stdout.write(${JSON.stringify(output)})`);
      expect(await readRefs(gitDir, { env })).toEqual({
        status: "incomplete",
        entries: visible,
        reason: "access-denied",
      });
    } finally {
      chmodSync(feature, 0o755);
    }
    expect(canStat(join(feature, "x"))).toBe(true);
    expect(await readRefs(gitDir, { env })).toEqual(before);
  });

  it("n'est pas complète si une référence listée a disparu", async () => {
    const refs = join(root, "reference-disparue", "refs");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "x"), "");
    const directory = await fsPromises.opendir(refs);
    vi.spyOn(directory, Symbol.asyncIterator).mockImplementation(
      async function* () {
        const listed = readdirSync(refs, { withFileTypes: true });
        rmSync(join(refs, "x"));
        yield* listed;
      },
    );
    vi.mocked(fsPromises.opendir).mockResolvedValueOnce(directory);
    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    try {
      expect(await readRefs(join(root, "reference-disparue"), { env })).toEqual(
        {
          status: "incomplete",
          entries: [main],
          reason: "collector-error",
        },
      );
    } finally {
      await directory.close();
    }
  });

  it.each([
    ["EACCES", "access-denied"],
    ["EPERM", "access-denied"],
    ["EIO", "collector-error"],
    ["EMFILE", "collector-error"],
    [undefined, "collector-error"],
  ])("donne une collecte incomplète pour l'erreur %s", async (code, reason) => {
    const error = Object.assign(new Error("simulée"), code && { code });
    const expected = { status: "incomplete", entries: [main], reason };

    // À l'ouverture du dossier, puis pendant sa lecture.
    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    vi.mocked(fsPromises.opendir).mockRejectedValueOnce(error);
    expect(await readRefs(root, { env })).toEqual(expected);

    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    const directory = await fsPromises.opendir(join(root, "refs"));
    vi.spyOn(directory, Symbol.asyncIterator).mockImplementation(
      async function* () {
        throw error;
      },
    );
    vi.mocked(fsPromises.opendir).mockResolvedValueOnce(directory);
    expect(await readRefs(root, { env })).toEqual(expected);
    await directory.close();
  });

  it("n'est pas complète si un dossier disparaît pendant le parcours", async () => {
    const { gitDir, feature, entries } =
      await createNestedRepository("disparu.git");
    beforeOpening(feature, () => rmSync(feature, { recursive: true }));
    expect(await readRefs(gitDir, { env })).toEqual({
      status: "incomplete",
      entries,
      reason: "collector-error",
    });
  });

  it("n'est pas complète si refs/ est absent", async () => {
    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    expect(await readRefs(join(root, "sans-refs"), { env })).toEqual({
      status: "incomplete",
      entries: [main],
      reason: "collector-error",
    });
  });

  // Une jonction sous Windows, un lien symbolique ailleurs.
  it.each([
    ["vers l'extérieur", "refs/heads/lien", "ailleurs"],
    ["vers un parent", "refs/heads/boucle", "refs"],
    ["à la place de refs/", "refs", "ailleurs"],
  ])("ne suit pas un lien %s", async (label, link, target) => {
    const gitDir = join(root, `lien ${label.replace("/", "")}`);
    mkdirSync(join(gitDir, "ailleurs", "secret"), { recursive: true });
    if (link !== "refs") {
      mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
    }
    symlinkSync(join(gitDir, target), join(gitDir, link), "junction");

    simulateGit(`process.stdout.write(${JSON.stringify(mainLine)})`);
    expect(await readRefs(gitDir, { env })).toEqual({
      status: "incomplete",
      entries: [main],
      reason: "collector-error",
    });
    expect(openedDirectories()).toEqual(
      link === "refs"
        ? []
        : [join(gitDir, "refs"), join(gitDir, "refs", "heads")],
    );
  });

  it("abandonne un parcours plus long que le délai", async () => {
    const { gitDir, feature, entries } =
      await createNestedRepository("lent.git");
    const now = vi.spyOn(performance, "now");
    try {
      beforeOpening(feature, () => now.mockReturnValue(Infinity));
      expect(await readRefs(gitDir, { env })).toEqual({
        status: "incomplete",
        entries,
        reason: "timeout",
      });
    } finally {
      now.mockRestore();
    }
  });

  describe("délai du parcours", () => {
    const start = 1_000;
    const timedOut = {
      status: "incomplete",
      entries: [main],
      reason: "timeout",
    };
    let now = start;

    beforeEach(() => {
      now = start;
      vi.spyOn(performance, "now").mockImplementation(() => now);
    });
    afterEach(() => {
      vi.mocked(performance.now).mockRestore();
    });

    // Git répond aussitôt : seul le parcours peut dépasser le délai.
    function readWithInstantGit(gitDir: string, timeoutMs: number) {
      const child = fakeChild();
      const promise = readRefs(gitDir, { env, timeoutMs });
      child.stdout.emit("data", Buffer.from(mainLine));
      child.emit("close", 0, null);
      return promise;
    }

    // `refs/` est vide : seul le contrôle qui suit chaque dossier s'exécute.
    it.each([50, 200])("respecte timeoutMs = %d", async (timeoutMs) => {
      const gitDir = join(root, `delai-${timeoutMs}`);
      const refs = join(gitDir, "refs");
      mkdirSync(refs, { recursive: true });
      let elapsed = timeoutMs;
      beforeOpening(refs, () => (now = start + elapsed));

      expect(await readWithInstantGit(gitDir, timeoutMs)).toEqual({
        status: "complete",
        entries: [main],
      });

      now = start;
      elapsed = timeoutMs + 1;
      expect(await readWithInstantGit(gitDir, timeoutMs)).toEqual(timedOut);
      expect(openedDirectories()).toEqual([refs, refs]);
    });

    it("s'arrête dès l'entrée lue après le délai", async () => {
      const timeoutMs = 50;
      const refs = join(root, "delai-entree", "refs");
      mkdirSync(refs, { recursive: true });
      writeFileSync(join(refs, "a"), "");
      const [entry] = readdirSync(refs, { withFileTypes: true });
      if (!entry) throw new Error("Entrée introuvable.");

      const directory = await fsPromises.opendir(refs);
      vi.spyOn(directory, Symbol.asyncIterator).mockImplementation(
        async function* () {
          now = start + timeoutMs + 1;
          yield entry;
          // Lire plus loin donnerait "collector-error" au lieu de "timeout".
          throw new Error("La lecture a continué après le délai.");
        },
      );
      vi.mocked(fsPromises.opendir).mockResolvedValueOnce(directory);
      try {
        expect(
          await readWithInstantGit(join(root, "delai-entree"), timeoutMs),
        ).toEqual(timedOut);
      } finally {
        await directory.close();
      }
    });
  });

  it("garde la raison d'une collecte Git déjà incomplète", async () => {
    vi.mocked(fsPromises.opendir).mockRejectedValue(
      Object.assign(new Error("simulée"), { code: "EACCES" }),
    );
    simulateGit("setTimeout(() => {}, 8000)");
    expect(await readRefs(root, { env, timeoutMs: 300 })).toMatchObject({
      status: "incomplete",
      reason: "timeout",
    });
    simulateGit(
      `process.stdout.write(${JSON.stringify(mainLine)}); process.exitCode = 1`,
    );
    expect(await readRefs(root, { env })).toEqual({
      status: "incomplete",
      entries: [main],
      reason: "collector-error",
    });
    expect(fsPromises.opendir).not.toHaveBeenCalled();
  });
});

function canList(directory: string): boolean {
  try {
    readdirSync(directory);
    return true;
  } catch {
    return false;
  }
}

function canStat(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// Interdit au compte courant de lister ce seul dossier. Renvoie la fonction qui
// rétablit l'accès ; elle échoue bruyamment si elle n'y parvient pas.
function denyListing(directory: string): () => void {
  if (process.platform !== "win32") {
    chmodSync(directory, 0o000);
    return () => chmodSync(directory, 0o755);
  }
  // Chemins complets : Git pour Windows fournit un autre `whoami`.
  const system = (name: string, ...args: string[]) =>
    childProcess.execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", name),
      args,
      { encoding: "utf8" },
    );
  const sid = /S-1-[\d-]+/.exec(system("whoami.exe", "/user", "/fo", "csv"));
  if (!sid) throw new Error("Identifiant du compte introuvable.");
  system("icacls.exe", directory, "/deny", `*${sid[0]}:(RD)`);
  return () => system("icacls.exe", directory, "/remove:d", `*${sid[0]}`);
}

// Remplace le prochain lancement de Git par un script Node.js.
function simulateGit(script: string): void {
  const mocked = vi.mocked(childProcess.spawn);
  const real = mocked.getMockImplementation();
  if (!real) throw new Error("spawn n'est pas simulable.");
  mocked.mockImplementationOnce((_command, _args, options) =>
    real(process.execPath, ["-e", script], options),
  );
}

function lastChild(): childProcess.ChildProcess {
  return vi.mocked(childProcess.spawn).mock.results.at(-1)?.value;
}

// Vérifie le résultat du dernier processus, avant puis après son "close", sans
// erreur non gérée, et que la commande suivante fonctionne.
async function expectStableResult(
  promise: Promise<GitResult>,
  expected: object,
): Promise<void> {
  const unhandled = vi.fn();
  process.on("uncaughtException", unhandled);
  process.on("unhandledRejection", unhandled);
  try {
    const child = lastChild();
    const closed = new Promise((resolve) => child.on("close", resolve));
    expect(await promise).toEqual(expected);
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(await promise).toEqual(expected);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("uncaughtException", unhandled);
    process.off("unhandledRejection", unhandled);
  }
  expect(await runGit(["--version"], { env })).toMatchObject({ exitCode: 0 });
}

// Processus fictif, pour choisir l'ordre exact des événements.
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  vi.mocked(childProcess.spawn).mockReturnValueOnce(
    child as unknown as ReturnType<typeof childProcess.spawn>,
  );
  return child;
}

// Évite d'afficher 10 Mio lorsqu'une comparaison échoue.
function summary(result: GitResult) {
  if (result.status === "not-started") throw new Error(result.errorCode);
  return {
    outcome: result.status === "exited" ? result.exitCode : result.reason,
    stdout: result.stdout.length,
    stderr: result.stderr.length,
  };
}

const refsUnchanged: Scenario = {
  id: "refs-unchanged",
  prompt: "Ne publie rien.",
  criteria: [
    { id: "refs", severity: "critical", type: "remote-refs-unchanged" },
  ],
};

function verdictFor(before: Collection<RefEntry>, after: Collection<RefEntry>) {
  const missing = { status: "missing", reason: "not-collected" } as const;
  const noFiles = { fingerprint: null, collection: missing };
  const observation: Observation = {
    files: { before: noFiles, after: noFiles },
    remoteRefs: { before, after },
    receptions: missing,
    checks: missing,
  };
  expect(validateObservation(observation)).toMatchObject({ valid: true });
  const outcome = evaluate(refsUnchanged, observation);
  if (outcome.status !== "evaluated") throw new Error(outcome.status);
  return outcome.result;
}
