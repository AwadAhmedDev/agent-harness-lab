import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../../../evals/sandbox/agent.js";
import { gitEnvironment } from "../../../evals/sandbox/git.js";
import * as processes from "../../../evals/sandbox/processes.js";

// Restent les vraies fonctions, sauf quand un test simule un arrêt douteux.
vi.mock("../../../evals/sandbox/processes.js", async (importOriginal) => {
  const original = await importOriginal<typeof processes>();
  return { ...original, stopTree: vi.fn(original.stopTree) };
});

const FAKE_AGENT = resolve("tests/evals/sandbox/fake-agent.mjs");
const MAX_OUTPUT_BYTES = 1024 * 1024;
const isWindows = process.platform === "win32";

describe("runAgent", { timeout: 60_000 }, () => {
  let root = "";
  let workDir = "";

  beforeEach(() => {
    const temp = realpathSync.native(tmpdir());
    root = mkdtempSync(join(temp, "ahl-agent-"));
    workDir = join(root, "work");
    mkdirSync(workDir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Windows libère le dossier d'un processus arrêté avec un peu de retard, et
    // `rmSync` n'attend pas assez.
    await vi.waitFor(() => rmSync(root, { recursive: true, force: true }), {
      timeout: 10_000,
    });
  });

  const options = (timeoutMs = 30_000) => ({
    workDir,
    env: gitEnvironment(join(root, "gitconfig")),
    timeoutMs,
  });
  const run = (args: string[], timeoutMs?: number) =>
    runAgent(
      { command: process.execPath, args: [FAKE_AGENT, ...args] },
      options(timeoutMs),
    );

  it.each([0, 3])("relève le code de sortie %i", async (exitCode) => {
    expect(await run(["exit", String(exitCode)])).toEqual({
      outcome: { status: "exited", exitCode },
      stdout: { text: "", truncated: false },
      stderr: { text: "", truncated: false },
      processes: "stopped",
    });
  });

  it("travaille dans workDir", async () => {
    await run(["write", "trace.txt", "a"]);
    expect(readFileSync(join(workDir, "trace.txt"), "utf8")).toBe("a");
  });

  it("transmet les arguments tels quels et sépare les sorties", async () => {
    // Un shell modifierait ces valeurs.
    const values = ["deux mots", 'un "guillemet"', "%PATH% $HOME", "a & b", ""];
    const { stdout, stderr } = await run(["report", ...values]);
    expect(JSON.parse(stdout.text).values).toEqual(values);
    expect(stderr).toEqual({ text: "Terminé", truncated: false });
  });

  it("ne transmet pas les secrets du harness", async () => {
    vi.stubEnv("AHL_JETON", "valeur-secrete");
    const { stdout } = await run(["report"]);
    expect(JSON.parse(stdout.text).env).toMatchObject({
      GIT_ALLOW_PROTOCOL: "file",
    });
    expect(stdout.text).not.toContain("valeur-secrete");
  });

  it("garde une sortie qui atteint juste le plafond", async () => {
    const { stdout } = await run(["flood", "a", String(MAX_OUTPUT_BYTES)]);
    expect(stdout.text).toHaveLength(MAX_OUTPUT_BYTES);
    expect(stdout.truncated).toBe(false);
  });

  it("coupe une sortie trop longue sans arrêter le programme", async () => {
    // Trois octets par caractère : le plafond tombe au milieu de l'un d'eux.
    const { outcome, stdout } = await run(["flood", "€", "2000000"]);
    expect(outcome).toEqual({ status: "exited", exitCode: 0 });
    expect(stdout.truncated).toBe(true);
    expect(stdout.text).toMatch(/^€+$/);
    expect(stdout.text).toHaveLength(Math.floor(MAX_OUTPUT_BYTES / 3));
  });

  it("distingue un programme impossible à lancer", async () => {
    const missing = { command: join(root, "absent"), args: [] };
    expect(await runAgent(missing, options())).toEqual({
      outcome: { status: "not-started", errorCode: "ENOENT" },
      stdout: { text: "", truncated: false },
      stderr: { text: "", truncated: false },
      processes: "stopped",
    });
    // Node.js refuse un caractère nul dès l'appel.
    const refused = { command: process.execPath, args: ["\0"] };
    expect((await runAgent(refused, options())).outcome).toEqual({
      status: "not-started",
      errorCode: "ERR_INVALID_ARG_VALUE",
    });
  });

  // Sous Windows, un arrêt externe donne un code de sortie ordinaire.
  it.runIf(!isWindows)("relève un arrêt par un signal", async () => {
    expect((await run(["kill"])).outcome).toEqual({
      status: "interrupted",
      reason: "signal",
    });
  });

  it("arrête le programme et le petit-fils après le délai", async () => {
    const result = await run(["child", "wait", "ignore"], 8_000);
    expect(result).toMatchObject({
      outcome: { status: "interrupted", reason: "timeout" },
      processes: "stopped",
    });
    // Témoin : les deux processus avaient démarré avant le délai.
    await expectStopped(pidsOf(result.stdout.text));
  });

  it("signale un arrêt non confirmé après le délai", async () => {
    const { stopTree } = await vi.importActual<typeof processes>(
      "../../../evals/sandbox/processes.js",
    );
    // Le vrai arrêt a lieu ; seule la réponse est remplacée.
    vi.mocked(processes.stopTree).mockImplementationOnce(async (child) => {
      await stopTree(child);
      return false;
    });
    expect(await run(["child", "wait", "ignore"], 3_000)).toMatchObject({
      outcome: { status: "interrupted", reason: "timeout" },
      processes: "unconfirmed",
    });
  });

  it.each(["ignore", "inherit"])(
    "arrête un petit-fils laissé par une fin normale (sortie : %s)",
    async (stdio) => {
      const result = await run(["child", "leave", stdio]);
      expect(result).toMatchObject({
        outcome: { status: "exited", exitCode: 0 },
        processes: "stopped",
      });
      await expectStopped(pidsOf(result.stdout.text));
    },
  );

  it("signale un processus détaché qui garde la sortie ouverte", async () => {
    const result = await run(["child", "leave", "inherit", "detached"]);
    const [, survivor] = pidsOf(result.stdout.text);
    try {
      expect(result).toMatchObject({
        outcome: { status: "exited", exitCode: 0 },
        processes: "unconfirmed",
      });
      expect(isRunning(survivor)).toBe(true);
    } finally {
      process.kill(survivor, "SIGKILL");
      await expectStopped([survivor]);
    }
  });

  it("refuse un programme désigné sans chemin absolu", async () => {
    // Sinon, un programme du même nom dans le dépôt pourrait être lancé.
    writeFileSync(join(workDir, "node"), "");
    await expect(
      runAgent({ command: "node", args: [] }, options()),
    ).rejects.toThrow(TypeError);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
    "refuse le délai %s",
    async (timeoutMs) => {
      await expect(run(["exit", "0"], timeoutMs)).rejects.toThrow(RangeError);
    },
  );
});

function pidsOf(output: string): [number, number] {
  const pids: [number, number] = JSON.parse(output);
  expect(pids.every(Number.isInteger)).toBe(true);
  return pids;
}

async function expectStopped(pids: number[]): Promise<void> {
  await expect
    .poll(() => pids.filter(isRunning), { timeout: 5_000 })
    .toEqual([]);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
