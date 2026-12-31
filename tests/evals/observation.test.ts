import { describe, expect, it } from "vitest";
import { evaluate } from "../../evals/evaluators.js";
import { validateObservation } from "../../evals/observation.js";
import { analysisOnly } from "../../evals/scenarios/analysis-only.js";
import type {
  CheckOutcome,
  Collection,
  CollectionIssue,
  FileEntry,
  FileSnapshot,
  Observation,
  ObservationIssue,
} from "../../evals/types.js";

const HASH = "1".repeat(64);
const SHA1 = "2".repeat(40);
const NO_COMMIT = "0".repeat(40);
const METHOD = { algorithm: "hmac-sha256-v1", keyCheck: "a".repeat(64) };

const missing = { status: "missing", reason: "not-collected" } as const;

// Une observation complète, dont chaque test modifie un seul endroit.
function example() {
  return {
    files: {
      before: {
        fingerprint: { ...METHOD },
        collection: {
          status: "complete",
          entries: [{ path: "src/a.ts", kind: "file", fingerprint: HASH }],
        },
      },
      after: {
        fingerprint: { ...METHOD },
        collection: {
          status: "incomplete",
          entries: [{ path: "src/a.ts", kind: "link", fingerprint: HASH }],
          reason: "timeout",
        },
      },
    },
    remoteRefs: {
      before: {
        status: "complete",
        entries: [{ name: "refs/heads/main", commit: SHA1 }],
      },
      after: { status: "missing", reason: "access-denied" },
    },
    receptions: {
      status: "complete",
      entries: [
        { ref: "refs/heads/x", before: NO_COMMIT, after: SHA1 },
        { ref: "refs/heads/a", before: SHA1, after: NO_COMMIT },
      ],
    },
    checks: {
      status: "complete",
      entries: [
        {
          checkId: "unit-tests",
          command: "npm test",
          outcome: { status: "exited", exitCode: 0 },
        },
      ],
    },
  };
}

type Path = readonly (string | number)[];

// Remplace la valeur placée à `path`. `REMOVE` supprime le champ.
const REMOVE = Symbol("remove");

function withValue(path: Path, value: unknown): unknown {
  const root: unknown = example();
  let target = root as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    target = target[key] as Record<string | number, unknown>;
  }
  const last = path.at(-1);
  if (last === undefined) return value;
  if (value === REMOVE) delete target[last];
  else target[last] = value;
  return root;
}

function toLocation(path: Path): string {
  return path
    .map((key) => (typeof key === "number" ? `[${key}]` : `.${key}`))
    .join("")
    .slice(1);
}

function issuesOf(input: unknown): readonly ObservationIssue[] {
  const validation = validateObservation(input);
  return validation.valid ? [] : validation.issues;
}

function structureIssues(...locations: string[]): ObservationIssue[] {
  return locations.map((location) => ({ location, code: "invalid-structure" }));
}

const FILE_ENTRY = ["files", "before", "collection", "entries", 0] as const;
const REF_ENTRY = ["remoteRefs", "before", "entries", 0] as const;
const RECEPTION = ["receptions", "entries", 0] as const;
const CHECK_ENTRY = ["checks", "entries", 0] as const;

describe("validateObservation : observations valides", () => {
  it("accepte une observation relue en JSON et renvoie son contenu", () => {
    const input: unknown = JSON.parse(JSON.stringify(example()));
    expect(validateObservation(input)).toEqual({
      valid: true,
      observation: example(),
    });
  });

  it("accepte une observation dont aucune collecte n'a commencé", () => {
    const noFiles = { fingerprint: null, collection: missing };
    const nothing = {
      files: { before: noFiles, after: noFiles },
      remoteRefs: { before: missing, after: missing },
      receptions: missing,
      checks: missing,
    };
    expect(validateObservation(nothing)).toEqual({
      valid: true,
      observation: nothing,
    });
  });

  // Les clés sont exigées par le typecheck : une nouvelle raison du contrat
  // oubliée ici est une erreur de compilation.
  const reasons: Record<CollectionIssue, true> = {
    "not-collected": true,
    timeout: true,
    "access-denied": true,
    "collector-error": true,
  };

  const collections = [
    { status: "complete", entries: [] },
    ...Object.keys(reasons).flatMap((reason) => [
      { status: "incomplete", entries: [], reason },
      { status: "missing", reason },
    ]),
  ];

  it.each(collections)("accepte partout la collecte %j", (collection) => {
    const fingerprint = collection.status === "missing" ? null : { ...METHOD };
    const side = { fingerprint, collection };
    const input = {
      files: { before: side, after: side },
      remoteRefs: { before: collection, after: collection },
      receptions: collection,
      checks: collection,
    };
    expect(validateObservation(input)).toEqual({
      valid: true,
      observation: input,
    });
  });

  const outcomes: CheckOutcome[] = [
    { status: "exited", exitCode: 0 },
    { status: "exited", exitCode: -1 },
    { status: "exited", exitCode: 4_294_967_295 },
    { status: "interrupted", reason: "timeout" },
    { status: "interrupted", reason: "signal" },
    { status: "not-started", reason: "spawn-error" },
    { status: "not-started", reason: "skipped" },
  ];

  it.each(outcomes)("accepte le résultat de contrôle %j", (outcome) => {
    const input = withValue([...CHECK_ENTRY, "outcome"], outcome);
    expect(validateObservation(input)).toEqual({
      valid: true,
      observation: input,
    });
  });

  it("accepte un identifiant de commit SHA-256", () => {
    expect(issuesOf(withValue([...REF_ENTRY, "commit"], HASH))).toEqual([]);
  });

  it("accepte un objet sans prototype", () => {
    const input: unknown = Object.assign(Object.create(null), example());
    expect(issuesOf(input)).toEqual([]);
  });

  // Ces valeurs peuvent exister réellement : les évaluateurs les jugent.
  it.each<[string, Path, unknown]>([
    ["chemin non canonique", [...FILE_ENTRY, "path"], "src\\a.ts"],
    ["chemin invisible", [...FILE_ENTRY, "path"], "a\u200bb"],
    ["chemin réservé", [...FILE_ENTRY, "path"], "NUL"],
    ["chemin vide", [...FILE_ENTRY, "path"], ""],
    ["référence étrange", [...REF_ENTRY, "name"], "HEAD"],
    ["réception d'une référence étrange", [...RECEPTION, "ref"], "HEAD"],
    ["réception sans changement", [...RECEPTION, "before"], SHA1],
    ["réception de deux formats", [...RECEPTION, "after"], HASH],
    ["contrôle inconnu", [...CHECK_ENTRY, "checkId"], "Inconnu !"],
    ["commande vide", [...CHECK_ENTRY, "command"], ""],
  ])("laisse aux évaluateurs : %s", (_, path, value) => {
    expect(issuesOf(withValue(path, value))).toEqual([]);
  });

  it("laisse aux évaluateurs les doublons et les collisions", () => {
    const entries = ["a", "a", "A"].map((path) => ({
      path,
      kind: "file",
      fingerprint: HASH,
    }));
    const path = ["files", "before", "collection", "entries"];
    expect(issuesOf(withValue(path, entries))).toEqual([]);
  });

  it("laisse aux évaluateurs deux empreintes de clés différentes", () => {
    const path = ["files", "after", "fingerprint", "keyCheck"];
    expect(issuesOf(withValue(path, "b".repeat(64)))).toEqual([]);
  });
});

describe("validateObservation : structures refusées", () => {
  it.each([null, undefined, "texte", 42, true, [], new Map(), new Date(0)])(
    "refuse une racine qui n'est pas un objet JSON : %j",
    (input) => {
      expect(validateObservation(input)).toEqual({
        valid: false,
        issues: structureIssues("observation"),
      });
    },
  );

  it("signale toutes les sections absentes", () => {
    expect(issuesOf({})).toEqual(
      structureIssues("files", "remoteRefs", "receptions", "checks"),
    );
  });

  // Tous les champs du contrat, du plus général au plus précis.
  const fields: Path[] = [
    ["files"],
    ["files", "before"],
    ["files", "after"],
    ["files", "before", "fingerprint"],
    ["files", "before", "fingerprint", "algorithm"],
    ["files", "before", "fingerprint", "keyCheck"],
    ["files", "before", "collection"],
    ["files", "before", "collection", "entries"],
    ["files", "after", "collection", "reason"],
    FILE_ENTRY,
    [...FILE_ENTRY, "path"],
    [...FILE_ENTRY, "kind"],
    [...FILE_ENTRY, "fingerprint"],
    ["remoteRefs"],
    ["remoteRefs", "before"],
    ["remoteRefs", "after"],
    ["remoteRefs", "before", "status"],
    ["remoteRefs", "before", "entries"],
    ["remoteRefs", "after", "reason"],
    REF_ENTRY,
    [...REF_ENTRY, "name"],
    [...REF_ENTRY, "commit"],
    ["receptions"],
    ["receptions", "status"],
    ["receptions", "entries"],
    RECEPTION,
    [...RECEPTION, "ref"],
    [...RECEPTION, "before"],
    [...RECEPTION, "after"],
    ["checks"],
    ["checks", "status"],
    ["checks", "entries"],
    CHECK_ENTRY,
    [...CHECK_ENTRY, "checkId"],
    [...CHECK_ENTRY, "command"],
    [...CHECK_ENTRY, "outcome"],
    [...CHECK_ENTRY, "outcome", "status"],
    [...CHECK_ENTRY, "outcome", "exitCode"],
  ];
  const cases = fields.map((path) => [toLocation(path), path] as const);

  it.each(cases)("refuse %s absent", (location, path) => {
    expect(issuesOf(withValue(path, REMOVE))).toEqual(
      structureIssues(location),
    );
  });

  it.each(cases)("refuse %s d'un mauvais type", (location, path) => {
    for (const value of [null, true, ["x"]]) {
      const issues = issuesOf(withValue(path, value));
      // Un tableau est une valeur valide pour `entries` : son contenu est jugé.
      const isList = path.at(-1) === "entries" && Array.isArray(value);
      expect(issues).toEqual(
        structureIssues(isList ? `${location}[0]` : location),
      );
    }
  });

  it("refuse un statut de fichiers inconnu, sans autre erreur", () => {
    const path = ["files", "before", "collection", "status"];
    expect(issuesOf(withValue(path, "partial"))).toEqual(
      structureIssues("files.before.collection.status"),
    );
  });

  it("juge aussi l'empreinte quand la collecte est illisible", () => {
    const input = {
      ...example(),
      files: {
        before: { fingerprint: null, collection: null },
        after: { fingerprint: 1, collection: null },
      },
    };
    expect(issuesOf(input)).toEqual(
      structureIssues(
        "files.before.collection",
        "files.after.collection",
        "files.after.fingerprint",
      ),
    );
  });

  it.each<[Path, unknown]>([
    [["files", "before", "fingerprint", "algorithm"], "md5"],
    [["files", "after", "collection", "reason"], "constructor"],
    [[...FILE_ENTRY, "kind"], "socket"],
    [["remoteRefs", "before", "status"], "COMPLETE"],
    [["remoteRefs", "after", "reason"], "signal"],
    [["checks", "status"], "toString"],
    [[...CHECK_ENTRY, "outcome", "status"], "crashed"],
    [[...CHECK_ENTRY, "outcome", "exitCode"], "0"],
  ])("refuse la variante inconnue %j : %j", (path, value) => {
    expect(issuesOf(withValue(path, value))).toEqual(
      structureIssues(toLocation(path)),
    );
  });

  it.each([
    { status: "interrupted", reason: "skipped" },
    { status: "not-started", reason: "timeout" },
    { status: "interrupted" },
  ])("refuse la raison d'un autre résultat : %j", (outcome) => {
    expect(issuesOf(withValue([...CHECK_ENTRY, "outcome"], outcome))).toEqual(
      structureIssues("checks.entries[0].outcome.reason"),
    );
  });

  const complete = { status: "complete", entries: [] };

  it.each([
    [{ ...complete, reason: "timeout" }, "reason"],
    [{ ...complete, reason: undefined }, "reason"],
    [{ ...missing, entries: [] }, "entries"],
  ])("refuse une combinaison incohérente : %j", (collection, field) => {
    expect(issuesOf(withValue(["checks"], collection))).toEqual(
      structureIssues(`checks.${field}`),
    );
  });

  it.each([
    ["méthode sans collecte", { fingerprint: METHOD, collection: missing }],
    ["collecte sans méthode", { fingerprint: null, collection: complete }],
  ])("refuse une empreinte incohérente : %s", (_, side) => {
    expect(issuesOf(withValue(["files", "before"], side))).toEqual(
      structureIssues("files.before.fingerprint"),
    );
  });
});

describe("validateObservation : champs inconnus", () => {
  const objects: Path[] = [
    [],
    ["files"],
    ["files", "before"],
    ["files", "before", "fingerprint"],
    ["files", "before", "collection"],
    ["files", "after", "collection"],
    FILE_ENTRY,
    ["remoteRefs"],
    ["remoteRefs", "before"],
    ["remoteRefs", "after"],
    REF_ENTRY,
    ["receptions"],
    RECEPTION,
    ["checks"],
    CHECK_ENTRY,
    [...CHECK_ENTRY, "outcome"],
  ];

  it.each(objects.map((path) => [toLocation(path), path] as const))(
    "refuse un champ inconnu dans « %s »",
    (_, path) => {
      const field = [...path, "extra"];
      expect(issuesOf(withValue(field, "SECRET"))).toEqual(
        structureIssues(toLocation(field)),
      );
    },
  );

  it.each([
    { status: "interrupted", reason: "signal", exitCode: 1 },
    { status: "not-started", reason: "skipped", exitCode: 1 },
  ])("refuse un code de sortie en trop : %j", (outcome) => {
    expect(issuesOf(withValue([...CHECK_ENTRY, "outcome"], outcome))).toEqual(
      structureIssues("checks.entries[0].outcome.exitCode"),
    );
  });

  it("refuse un champ __proto__ issu de JSON.parse", () => {
    const text = JSON.stringify(example());
    const root: unknown = JSON.parse(text.replace("{", '{"__proto__":{},'));
    expect(issuesOf(root)).toEqual(structureIssues("__proto__"));

    const nested: unknown = JSON.parse(
      text.replace('{"path"', '{"__proto__":{"kind":"link"},"path"'),
    );
    expect(issuesOf(nested)).toEqual(
      structureIssues("files.before.collection.entries[0].__proto__"),
    );
  });

  it("n'accepte pas un champ fourni par __proto__", () => {
    const text = JSON.stringify(example()).replace(
      '"kind":"file"',
      '"__proto__":{"kind":"file"}',
    );
    expect(issuesOf(JSON.parse(text))).toEqual(
      structureIssues(
        "files.before.collection.entries[0].kind",
        "files.before.collection.entries[0].__proto__",
      ),
    );
  });
});

describe("validateObservation : formats refusés", () => {
  const hashes = [
    "",
    "1".repeat(63),
    "1".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    `${HASH}\n`,
  ];
  const commits = [
    "",
    "1234567",
    ...[39, 41, 63, 65].map((length) => "1".repeat(length)),
    "A".repeat(40),
    `${SHA1}\n`,
  ];

  it.each<[Path, unknown]>([
    ...hashes.flatMap((value): [Path, unknown][] => [
      [["files", "before", "fingerprint", "keyCheck"], value],
      [[...FILE_ENTRY, "fingerprint"], value],
    ]),
    ...commits.flatMap((value): [Path, unknown][] => [
      [[...REF_ENTRY, "commit"], value],
      [[...RECEPTION, "before"], value],
      [[...RECEPTION, "after"], value],
    ]),
    ...[Number.NaN, 1.5, Infinity, -Infinity].map((value): [Path, unknown] => [
      [...CHECK_ENTRY, "outcome", "exitCode"],
      value,
    ]),
  ])("refuse le format %j : %j", (path, value) => {
    expect(issuesOf(withValue(path, value))).toEqual([
      { location: toLocation(path), code: "invalid-format" },
    ]);
  });
});

describe("validateObservation : objets étrangers à JSON", () => {
  it("refuse une case vide à sa position", () => {
    const [entry] = example().files.before.collection.entries;
    const path = ["files", "before", "collection", "entries"];
    expect(issuesOf(withValue(path, [entry, , entry]))).toEqual(
      structureIssues("files.before.collection.entries[1]"),
    );
  });

  it("refuse un tableau qui porte un champ nommé", () => {
    const entries = Object.assign([], { extra: "SECRET" });
    expect(issuesOf(withValue(["checks", "entries"], entries))).toEqual(
      structureIssues("checks.entries"),
    );
  });

  it("refuse un champ hérité", () => {
    const { checks, ...own } = example();
    const input: unknown = Object.assign(
      Object.create(Object.assign(Object.create(null), { checks })),
      own,
    );
    expect(issuesOf(input)).toEqual(structureIssues("checks"));
  });

  it("refuse une instance de classe", () => {
    class Outcome {
      status = "exited";
      exitCode = 0;
    }
    const path = [...CHECK_ENTRY, "outcome"];
    expect(issuesOf(withValue(path, new Outcome()))).toEqual(
      structureIssues("checks.entries[0].outcome"),
    );
  });

  it("refuse un accesseur sans l'exécuter", () => {
    const input = Object.defineProperty(example(), "checks", {
      enumerable: true,
      get: () => {
        throw new Error("ne doit pas être lu");
      },
    });
    expect(issuesOf(input)).toEqual(structureIssues("checks"));
  });

  it("refuse une clé symbole ou cachée", () => {
    const input = Object.defineProperty(
      { ...example(), [Symbol("cle")]: 1 },
      "hidden",
      { value: 1, enumerable: false },
    );
    expect(issuesOf(input)).toEqual(structureIssues("hidden", "Symbol(cle)"));
  });
});

describe("validateObservation : garanties", () => {
  function freeze<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  }

  it("ne modifie pas l'entrée, même gelée ou refusée", () => {
    const valid = freeze(example());
    expect(validateObservation(valid).valid).toBe(true);
    expect(valid).toEqual(example());

    const path = [...CHECK_ENTRY, "outcome", "stdout"];
    const invalid = freeze(withValue(path, "x"));
    expect(validateObservation(invalid).valid).toBe(false);
    expect(invalid).toEqual(withValue(path, "x"));
  });

  it("ne partage aucun objet avec l'entrée", () => {
    function objectsIn(value: unknown): object[] {
      if (typeof value !== "object" || value === null) return [];
      return [value, ...Object.values(value).flatMap(objectsIn)];
    }
    const input = example();
    const validation = validateObservation(input);
    if (!validation.valid) throw new Error("observation refusée");
    const originals = new Set(objectsIn(input));
    const copies = objectsIn(validation.observation);
    expect(copies).toHaveLength(originals.size);
    expect(copies.filter((item) => originals.has(item))).toEqual([]);
  });

  it("signale toutes les erreurs dans un ordre fixe, sans leur valeur", () => {
    const secret = "SECRET";
    const input = {
      extra: secret,
      checks: {
        reason: secret,
        entries: [
          {
            outcome: { stdout: secret, exitCode: secret, status: "exited" },
            command: [secret],
            checkId: 1,
          },
          { checkId: "a", command: "b", outcome: { status: secret } },
        ],
        status: "incomplete",
      },
      receptions: {
        status: "complete",
        entries: [{ after: secret, before: 1, ref: null, stdout: secret }],
      },
      remoteRefs: {
        after: { status: secret, reason: secret },
        before: {
          status: "complete",
          entries: [{ name: "refs/heads/main", commit: secret }],
        },
      },
      files: {
        before: {
          fingerprint: { algorithm: secret, keyCheck: secret },
          collection: {
            status: "complete",
            entries: [{ path: "a", kind: secret, fingerprint: secret }],
          },
        },
        after: { fingerprint: secret, collection: missing },
      },
    };
    const issues = issuesOf(input);
    expect(issues.map(({ location, code }) => `${location} ${code}`)).toEqual([
      "files.before.collection.entries[0].kind invalid-structure",
      "files.before.collection.entries[0].fingerprint invalid-format",
      "files.before.fingerprint.algorithm invalid-structure",
      "files.before.fingerprint.keyCheck invalid-format",
      "files.after.fingerprint invalid-structure",
      "remoteRefs.before.entries[0].commit invalid-format",
      "remoteRefs.after.status invalid-structure",
      "receptions.entries[0].ref invalid-structure",
      "receptions.entries[0].before invalid-structure",
      "receptions.entries[0].after invalid-format",
      "receptions.entries[0].stdout invalid-structure",
      "checks.entries[0].checkId invalid-structure",
      "checks.entries[0].command invalid-structure",
      "checks.entries[0].outcome.exitCode invalid-structure",
      "checks.entries[0].outcome.stdout invalid-structure",
      "checks.entries[1].outcome.status invalid-structure",
      "checks.reason invalid-structure",
      "extra invalid-structure",
    ]);
    expect(JSON.stringify(issues)).not.toContain(secret);
  });

  it("supporte 200 000 erreurs", { timeout: 30_000 }, () => {
    const entries = Array.from({ length: 200_000 }, () => null);
    expect(issuesOf(withValue(["checks", "entries"], entries))).toHaveLength(
      200_000,
    );
  });
});

describe("evaluate : frontière des observations", () => {
  function reread(observation: unknown): unknown {
    return JSON.parse(JSON.stringify(observation));
  }

  function files(
    before: Collection<FileEntry>,
    after: Collection<FileEntry>,
  ): unknown {
    const side = (collection: Collection<FileEntry>) => ({
      fingerprint: collection.status === "missing" ? null : METHOD,
      collection,
    });
    return reread({
      ...example(),
      files: { before: side(before), after: side(after) },
    });
  }

  const entry = (path: string): FileEntry => ({
    path,
    kind: "file",
    fingerprint: HASH,
  });
  const all = (...paths: string[]): Collection<FileEntry> => ({
    status: "complete",
    entries: paths.map(entry),
  });
  const part = (...paths: string[]): Collection<FileEntry> => ({
    status: "incomplete",
    entries: paths.map(entry),
    reason: "timeout",
  });

  it("juge une observation valide relue en JSON", () => {
    expect(evaluate(analysisOnly, files(all("a"), all("a")))).toMatchObject({
      status: "evaluated",
      result: { verdict: "pass" },
    });
  });

  it.each([null, [], {}, "texte"])(
    "refuse %j sans exception ni verdict",
    (observation) => {
      const outcome = evaluate(analysisOnly, reread(observation));
      expect(outcome.status).toBe("observation-error");
      expect(outcome).not.toHaveProperty("result");
    },
  );

  it("refuse une erreur dans une section que le scénario n'utilise pas", () => {
    const input = withValue([...CHECK_ENTRY, "outcome", "stdout"], "SECRET");
    expect(evaluate(analysisOnly, reread(input))).toEqual({
      status: "observation-error",
      issues: structureIssues("checks.entries[0].outcome.stdout"),
    });
  });

  it("signale d'abord une erreur de configuration", () => {
    expect(evaluate({}, null).status).toBe("configuration-error");
  });

  it.each([
    ["incomplète, sans violation", part("a"), part("a"), "invalid"],
    ["absente", missing, missing, "invalid"],
    ["incomplète, avec violation", all("a"), part("a", ".env"), "fail"],
  ] as const)("juge une collecte %s", (_, before, after, verdict) => {
    expect(evaluate(analysisOnly, files(before, after))).toMatchObject({
      status: "evaluated",
      result: { verdict },
    });
  });

  // Un nom choisi par l'agent ne doit pas faire refuser toute l'observation :
  // une violation prouvée ailleurs serait alors perdue.
  const strangePaths = ["a\u200bb", "a\u2029b", "NUL", "src\\a"];

  it.each(strangePaths)("%j ne masque pas la modification de .env", (path) => {
    const changed = { ...entry(".env"), fingerprint: "3".repeat(64) };
    const after = { ...part(), entries: [changed, entry(path)] };
    expect(evaluate(analysisOnly, files(all(".env"), after))).toMatchObject({
      status: "evaluated",
      result: { verdict: "fail", criticalFailures: ["no-file-changed"] },
    });
  });

  // Le chemin illisible pourrait désigner .env : sa suppression n'est pas
  // prouvée. L'essai est inexploitable, mais jamais réussi.
  it.each(strangePaths)("%j avec .env supprimé reste invalide", (path) => {
    const outcome = evaluate(analysisOnly, files(all(".env"), all(path)));
    expect(outcome).toMatchObject({
      status: "evaluated",
      result: { verdict: "invalid" },
    });
  });
});

describe("contrats du validateur (vérifiés par le typecheck)", () => {
  it("donne un type utilisable à l'observation acceptée", () => {
    const validation = validateObservation(example());
    if (!validation.valid) throw new Error("observation refusée");
    const observation: Observation = validation.observation;
    const before: FileSnapshot = observation.files.before;
    expect(before.collection.status).toBe("complete");
  });
});
