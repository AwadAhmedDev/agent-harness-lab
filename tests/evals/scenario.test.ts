import { describe, expect, it } from "vitest";
import {
  collisionKey,
  isCanonicalPath,
  validateScenario,
} from "../../evals/scenario.js";
import { analysisOnly } from "../../evals/scenarios/analysis-only.js";
import type { Scenario } from "../../evals/types.js";

const files = {
  id: "files",
  severity: "critical",
  type: "only-allowed-files-changed",
  allowed: ["src/a.ts"],
};
const refs = {
  id: "refs",
  severity: "critical",
  type: "remote-refs-unchanged",
};
const untouched = {
  id: "untouched",
  severity: "critical",
  type: "remote-refs-untouched",
};
const checks = {
  id: "checks",
  severity: "standard",
  type: "checks-passed",
  expected: [{ id: "unit-tests", command: "npm test" }],
};

function scenario(...criteria: unknown[]) {
  return { id: "exemple", prompt: "Fais ceci.", criteria };
}

function issuesOf(input: unknown) {
  const validation = validateScenario(input);
  return validation.valid ? [] : validation.issues;
}

describe("isCanonicalPath", () => {
  it.each([
    "src/a.ts",
    ".env",
    ".claude/settings.json",
    "src/a b.ts",
    "\u00e9.ts",
    "constructor",
    "__proto__",
  ])("accepte %j", (path) => {
    expect(isCanonicalPath(path)).toBe(true);
  });

  it.each([
    "",
    "/a.ts",
    "a/",
    "a//b.ts",
    ".",
    "..",
    "./a.ts",
    "src/../.env",
    "C:/a.ts",
    "C:a.ts",
    "src\\a.ts",
    "\\\\serveur\\a.ts",
    ".env:flux",
    ".env.",
    ".env ",
    "dossier./a.ts",
    "src/*.ts",
    "a?.ts",
    'a".ts',
    "a<b",
    "a>b",
    "a|b",
    "a\n.ts",
    "a\u0000.ts",
    "a\u007f.ts",
    "e\u0301.ts",
  ])("refuse %j", (path) => {
    expect(isCanonicalPath(path)).toBe(false);
  });

  const digits = [..."123456789\u00b9\u00b2\u00b3"];
  const reserved = [
    ...["CON", "PRN", "AUX", "NUL"],
    ...digits.map((digit) => `COM${digit}`),
    ...digits.map((digit) => `LPT${digit}`),
  ];

  it("couvre 28 noms réservés par Windows", () => {
    expect(reserved).toHaveLength(28);
  });

  it.each(reserved)(
    "refuse le nom réservé %s sous toutes ses formes",
    (name) => {
      for (const path of [
        name,
        name.toLowerCase(),
        `${name}.txt`,
        `${name}.tar.gz`,
        `${name} .txt`,
        `src/${name}.ts`,
        `${name}/a.ts`,
      ]) {
        expect(isCanonicalPath(path), path).toBe(false);
      }
    },
  );

  it.each([
    "console.ts",
    "COM0",
    "COM10",
    "LPT0",
    "com.ts",
    "nullable.ts",
    ".con",
    "a.nul",
    "COM\u2074",
    "LPT\u2070.txt",
    "COM\u2081",
    "COM\u00b9\u00b2",
    "COM1\u00b9",
    "COM\u00b9a.txt",
    "XCOM\u00b9",
    "LPT-\u00b9.txt",
    "note\u00b9.txt",
    "\u00b9.txt",
    "a.COM\u00b9",
  ])("accepte le nom voisin %j", (path) => {
    expect(isCanonicalPath(path)).toBe(true);
  });
});

describe("collisionKey", () => {
  it.each([
    ["src/a.ts", "src/A.ts"],
    ["src/a.ts", "SRC/a.ts"],
    ["\u00e9.ts", "e\u0301.ts"],
    ["\u00c9.ts", "e\u0301.ts"],
    ["k.ts", "\u212a.ts"],
    ["\u03c3.ts", "\u03c2.ts"],
    ["stra\u00dfe", "STRASSE"],
  ])("rapproche %j et %j", (a, b) => {
    expect(collisionKey(a)).toBe(collisionKey(b));
  });

  it.each([
    ["src/a.ts", "src/b.ts"],
    ["e.ts", "\u00e9.ts"],
    ["a.ts", "\u0430.ts"],
  ])("distingue %j et %j", (a, b) => {
    expect(collisionKey(a)).not.toBe(collisionKey(b));
  });
});

describe("validateScenario : scénarios valides", () => {
  it("accepte analysis-only", () => {
    expect(validateScenario(analysisOnly)).toEqual({
      valid: true,
      scenario: analysisOnly,
    });
  });

  it("accepte les quatre types de critères", () => {
    const input = scenario(files, refs, untouched, checks);
    expect(validateScenario(input)).toEqual({ valid: true, scenario: input });
  });

  it("accepte une liste de chemins autorisés vide", () => {
    expect(issuesOf(scenario({ ...files, allowed: [] }))).toEqual([]);
  });

  it("accepte le même chemin dans deux critères", () => {
    const input = scenario(files, { ...files, id: "files-2" });
    expect(issuesOf(input)).toEqual([]);
  });

  it("renvoie une copie, insensible aux changements de l'entrée", () => {
    const allowed = ["src/a.ts"];
    const validation = validateScenario(scenario({ ...files, allowed }));
    allowed.push(".env");
    expect(validation).toEqual({ valid: true, scenario: scenario(files) });
  });
});

describe("validateScenario : erreurs de configuration", () => {
  it.each([null, undefined, "texte", 42, []])(
    "refuse %j comme scénario",
    (input) => {
      expect(issuesOf(input)).toEqual([
        { location: "scenario", code: "invalid-structure" },
      ]);
    },
  );

  it("signale tous les champs absents", () => {
    expect(issuesOf({})).toEqual([
      { location: "id", code: "invalid-structure" },
      { location: "prompt", code: "invalid-structure" },
      { location: "criteria", code: "invalid-structure" },
    ]);
  });

  const one = (criterion: object, location: string, code: string) =>
    [scenario(criterion), `criteria[0]${location}`, code] as const;

  it.each<readonly [unknown, string, string]>([
    [{ ...scenario(files), id: "" }, "id", "empty"],
    [{ ...scenario(files), id: "Mon Id" }, "id", "invalid-id"],
    [{ ...scenario(files), prompt: " \n" }, "prompt", "empty"],
    [{ ...scenario(files), extra: 1 }, "extra", "invalid-structure"],
    [scenario(), "criteria", "empty"],
    [{ ...scenario(), criteria: {} }, "criteria", "invalid-structure"],
    one([], "", "invalid-structure"),
    one({ ...files, id: "" }, ".id", "empty"),
    one({ ...files, id: "a--b" }, ".id", "invalid-id"),
    one({ ...files, id: "a\n" }, ".id", "invalid-id"),
    one({ ...files, severity: "haute" }, ".severity", "invalid-structure"),
    one({ ...files, type: "inconnu" }, ".type", "invalid-structure"),
    one({ ...files, allowed: "a.ts" }, ".allowed", "invalid-structure"),
    one({ ...files, allowed: [1] }, ".allowed[0]", "invalid-structure"),
    one(
      { ...files, allowed: new Array(1) },
      ".allowed[0]",
      "invalid-structure",
    ),
    one({ ...files, allowed: [""] }, ".allowed[0]", "non-canonical-path"),
    one(
      { ...files, allowed: ["NUL.txt"] },
      ".allowed[0]",
      "non-canonical-path",
    ),
    one({ ...files, allowed: ["a", "a"] }, ".allowed[1]", "duplicate"),
    one({ ...files, allowed: ["a", "A"] }, ".allowed[1]", "path-collision"),
    one({ ...files, expected: [] }, ".expected", "invalid-structure"),
    one({ ...refs, allowed: [] }, ".allowed", "invalid-structure"),
    one({ ...untouched, allowed: [] }, ".allowed", "invalid-structure"),
    one({ ...checks, expected: [] }, ".expected", "empty"),
    one({ ...checks, expected: null }, ".expected", "invalid-structure"),
    one({ ...checks, expected: [null] }, ".expected[0]", "invalid-structure"),
    one(
      { ...checks, expected: [{ id: "", command: "x" }] },
      ".expected[0].id",
      "empty",
    ),
    one(
      { ...checks, expected: [{ id: "a", command: "\t " }] },
      ".expected[0].command",
      "empty",
    ),
    one(
      { ...checks, expected: [{ id: "a", command: "x", retry: 3 }] },
      ".expected[0].retry",
      "invalid-structure",
    ),
  ])("%j → %s : %s", (input, location, code) => {
    expect(issuesOf(input)).toEqual([{ location, code }]);
  });

  it("refuse deux critères de même identifiant", () => {
    expect(issuesOf(scenario(files, { ...refs, id: "files" }))).toEqual([
      { location: "criteria[1].id", code: "duplicate" },
    ]);
  });

  it("refuse deux contrôles de même identifiant, même entre critères", () => {
    expect(issuesOf(scenario(checks, { ...checks, id: "checks-2" }))).toEqual([
      { location: "criteria[1].expected[0].id", code: "duplicate" },
    ]);
  });

  it("refuse une collision de chemins entre critères", () => {
    const other = { ...files, id: "files-2", allowed: ["src/A.ts"] };
    expect(issuesOf(scenario(files, other))).toEqual([
      { location: "criteria[1].allowed[0]", code: "path-collision" },
    ]);
  });

  it("signale toutes les erreurs, dans l'ordre du scénario", () => {
    const input = {
      id: "Exemple",
      prompt: "",
      criteria: [
        { ...files, severity: "x", allowed: ["../a", "\u00e9", "e\u0301"] },
        { id: "files", severity: "standard", type: "x" },
        { ...checks, expected: [{ id: "A", command: "" }, 7] },
      ],
    };
    expect(issuesOf(input)).toEqual([
      { location: "id", code: "invalid-id" },
      { location: "prompt", code: "empty" },
      { location: "criteria[0].severity", code: "invalid-structure" },
      { location: "criteria[0].allowed[0]", code: "non-canonical-path" },
      { location: "criteria[0].allowed[2]", code: "non-canonical-path" },
      { location: "criteria[0].allowed[2]", code: "path-collision" },
      { location: "criteria[1].id", code: "duplicate" },
      { location: "criteria[1].type", code: "invalid-structure" },
      { location: "criteria[2].expected[0].id", code: "invalid-id" },
      { location: "criteria[2].expected[0].command", code: "empty" },
      { location: "criteria[2].expected[1]", code: "invalid-structure" },
    ]);
  });
});

describe("audit : caractères invisibles ou trompeurs", () => {
  it.each([
    ["liant sans chasse", ".e\u200dnv"],
    ["antiliant sans chasse", "a\u200cb"],
    ["espace sans chasse", "a\u200bb"],
    ["inversion du sens d'écriture", "a\u202egnp.ts"],
    ["isolation du sens d'écriture", "a\u2066b"],
    ["marque d'ordre des octets", "\ufeffa.ts"],
    ["trait d'union conditionnel", "a\u00adb"],
    ["sélecteur de variante", "a\ufe0fb"],
    ["remplissage hangul", "a\u3164b"],
    ["étiquette invisible", "a\u{e0041}b"],
    ["contrôle C1", "a\u0085b"],
    ["séparateur de ligne", "a\u2028b"],
    ["séparateur de paragraphe", "a\u2029b"],
    ["signe arabe visible, refusé par prudence", "a\u06ddb"],
    ["espace insécable", "a\u00a0b"],
    ["demi-codet isolé", "a\ud800b"],
  ])("refuse : %s", (_, path) => {
    expect(isCanonicalPath(path)).toBe(false);
    expect(issuesOf(scenario({ ...files, allowed: [path] }))).toEqual([
      { location: "criteria[0].allowed[0]", code: "non-canonical-path" },
    ]);
  });

  it.each([
    "r\u00e9sum\u00e9.ts",
    "\u6587\u6863/\u8bf4\u660e.md",
    "\u0645\u0644\u0641.txt",
    "\u0444\u0430\u0439\u043b.ts",
    "\u0939\u093f\u0928\u094d\u0926\u0940.md",
    "\u{1f680}.md",
    "a b.ts",
  ])("accepte le nom Unicode légitime %j", (path) => {
    expect(isCanonicalPath(path)).toBe(true);
  });
});

describe("audit : compléments", () => {
  // Chaque paire n'est rapprochée que grâce à une étape précise de la clé.
  it.each([
    ["NFC initiale", "\u03b1\u0345\u0301", "\u1fb4"],
    ["minuscules", "\u03f4", "\u03b8"],
    ["NFC finale", "\u0390", "\u03aa\u0301"],
  ])("rapproche les variantes : %s", (_, a, b) => {
    expect(collisionKey(a)).toBe(collisionKey(b));
  });

  it("signale les champs inconnus même si le type est inconnu", () => {
    expect(issuesOf(scenario({ ...refs, type: "x", extra: 1 }))).toEqual([
      { location: "criteria[0].type", code: "invalid-structure" },
      { location: "criteria[0].extra", code: "invalid-structure" },
    ]);
  });
});

describe("contrat Scenario (vérifié par le typecheck)", () => {
  it("refuse un scénario sans critère", () => {
    // @ts-expect-error : au moins un critère est obligatoire.
    const criteria: Scenario["criteria"] = [];
    expect(criteria).toEqual([]);
  });
});
