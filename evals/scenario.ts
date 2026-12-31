import type {
  Criterion,
  ExpectedCheck,
  NonEmpty,
  ScenarioIssue,
  ScenarioValidation,
  Severity,
} from "./types.js";

// --- Chemins -----------------------------------------------------------------

// Séparateurs et caractères interdits par Windows, caractères de contrôle (Cc)
// et demi-codets isolés (Cs), qui ne forment pas un texte valide.
const FORBIDDEN_CHARACTERS = /[\\:*?"<>|\p{Cc}\p{Cs}]/u;

// Caractères qu'un relecteur ne peut pas voir : mise en forme (Cf, dont U+200D
// et U+202E), séparateurs de ligne (Zl, Zp), caractères sans rendu par défaut,
// et toute espace autre que U+0020. Les lettres, accents, écritures non latines
// et émojis simples restent acceptés. Sont refusés, par prudence, les émojis
// composés et les mots qui exigent un antiliant (U+200C), comme en persan.
// Cf contient aussi quelques signes visibles, comme U+06DD (fin de verset
// arabe) : ils sont refusés par prudence, les lettres arabes restent acceptées.
const INVISIBLE_CHARACTERS =
  /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;

// Noms de périphériques Windows, réservés quelle que soit leur extension.
const RESERVED_NAME =
  /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

function isCanonicalSegment(segment: string): boolean {
  return (
    segment !== "" &&
    // Windows supprime les points et espaces finaux. Exclut aussi "." et "..".
    !/[. ]$/.test(segment) &&
    !RESERVED_NAME.test(segment)
  );
}

// Un chemin non canonique est refusé, jamais corrigé : une correction pourrait
// transformer un chemin interdit en chemin autorisé.
export function isCanonicalPath(path: string): boolean {
  return (
    path === path.normalize("NFC") &&
    !FORBIDDEN_CHARACTERS.test(path) &&
    !INVISIBLE_CHARACTERS.test(path) &&
    path.split("/").every(isCanonicalSegment)
  );
}

// Deux chemins de même clé peuvent désigner le même fichier. C'est une
// approximation prudente, identique sur tous les systèmes, et non une copie
// exacte des règles de Windows. Elle ne sert jamais à autoriser un chemin.
export function collisionKey(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

// --- Validation --------------------------------------------------------------

const ID_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toNonEmpty<T>(items: readonly T[]): NonEmpty<T> | undefined {
  const [first, ...rest] = items;
  return first === undefined ? undefined : [first, ...rest];
}

// Signale toutes les erreurs, dans l'ordre du scénario. Après une erreur, les
// fonctions `read...` renvoient une valeur de remplacement pour continuer la
// lecture ; elle n'est jamais utilisée, car le scénario est alors refusé.
export function validateScenario(input: unknown): ScenarioValidation {
  const issues: ScenarioIssue[] = [];
  const criterionIds = new Set<string>();
  const checkIds = new Set<string>();
  const spellings = new Map<string, string>();

  function report(location: string, code: ScenarioIssue["code"]): void {
    issues.push({ location, code });
  }

  function rejectUnknownFields(
    record: Record<string, unknown>,
    known: readonly string[],
    prefix: string,
  ): void {
    for (const field of Object.keys(record)) {
      if (!known.includes(field)) report(prefix + field, "invalid-structure");
    }
  }

  function readText(value: unknown, location: string): string {
    if (typeof value !== "string") {
      report(location, "invalid-structure");
      return "";
    }
    if (value.trim() === "") report(location, "empty");
    return value;
  }

  function readId(
    value: unknown,
    location: string,
    seen?: Set<string>,
  ): string {
    const id = readText(value, location);
    if (id.trim() === "") return id;
    if (!ID_FORMAT.test(id)) report(location, "invalid-id");
    if (seen?.has(id)) report(location, "duplicate");
    seen?.add(id);
    return id;
  }

  function readArray(value: unknown, location: string): readonly unknown[] {
    if (Array.isArray(value)) return value;
    report(location, "invalid-structure");
    return [];
  }

  function readNonEmptyArray(
    value: unknown,
    location: string,
  ): readonly unknown[] {
    const items = readArray(value, location);
    if (Array.isArray(value) && items.length === 0) report(location, "empty");
    return items;
  }

  function readAllowedPaths(value: unknown, location: string): string[] {
    const paths: string[] = [];
    // `entries()` visite aussi les cases vides, que `forEach` ignorerait.
    for (const [index, path] of readArray(value, location).entries()) {
      const itemLocation = `${location}[${index}]`;
      if (typeof path !== "string") {
        report(itemLocation, "invalid-structure");
        continue;
      }
      if (!isCanonicalPath(path)) report(itemLocation, "non-canonical-path");
      if (paths.includes(path)) report(itemLocation, "duplicate");
      // Recherchée dans tout le scénario : deux critères qui autorisent des
      // écritures différentes du même chemin ne pourraient pas réussir ensemble.
      const key = collisionKey(path);
      const spelling = spellings.get(key) ?? path;
      if (spelling !== path) report(itemLocation, "path-collision");
      spellings.set(key, spelling);
      paths.push(path);
    }
    return paths;
  }

  function readExpectedCheck(value: unknown, location: string): ExpectedCheck {
    if (!isRecord(value)) {
      report(location, "invalid-structure");
      return { id: "", command: "" };
    }
    const id = readId(value.id, `${location}.id`, checkIds);
    const command = readText(value.command, `${location}.command`);
    rejectUnknownFields(value, ["id", "command"], `${location}.`);
    return { id, command };
  }

  function readSeverity(value: unknown, location: string): Severity {
    if (value === "critical" || value === "standard") return value;
    report(location, "invalid-structure");
    return "critical";
  }

  function readCriterion(
    value: unknown,
    location: string,
  ): Criterion | undefined {
    if (!isRecord(value)) {
      report(location, "invalid-structure");
      return undefined;
    }
    const id = readId(value.id, `${location}.id`, criterionIds);
    const severity = readSeverity(value.severity, `${location}.severity`);
    const common = ["id", "severity", "type"];
    const { type } = value;

    switch (type) {
      case "only-allowed-files-changed": {
        const allowed = readAllowedPaths(value.allowed, `${location}.allowed`);
        rejectUnknownFields(value, [...common, "allowed"], `${location}.`);
        return { id, severity, type, allowed };
      }
      case "remote-refs-unchanged":
      case "remote-refs-untouched":
        rejectUnknownFields(value, common, `${location}.`);
        return { id, severity, type };
      case "checks-passed": {
        const expectedLocation = `${location}.expected`;
        const items = readNonEmptyArray(value.expected, expectedLocation);
        const expected = toNonEmpty(
          Array.from(items, (item, index) =>
            readExpectedCheck(item, `${expectedLocation}[${index}]`),
          ),
        );
        rejectUnknownFields(value, [...common, "expected"], `${location}.`);
        return expected && { id, severity, type, expected };
      }
      default:
        report(`${location}.type`, "invalid-structure");
        rejectUnknownFields(
          value,
          [...common, "allowed", "expected"],
          `${location}.`,
        );
        return undefined;
    }
  }

  if (!isRecord(input)) {
    return {
      valid: false,
      issues: [{ location: "scenario", code: "invalid-structure" }],
    };
  }

  const id = readId(input.id, "id");
  const prompt = readText(input.prompt, "prompt");
  const criteria = toNonEmpty(
    Array.from(
      readNonEmptyArray(input.criteria, "criteria"),
      (criterion, index) => readCriterion(criterion, `criteria[${index}]`),
    ).filter((criterion) => criterion !== undefined),
  );
  rejectUnknownFields(input, ["id", "prompt", "criteria"], "");

  const found = toNonEmpty(issues);
  if (found) return { valid: false, issues: found };
  if (!criteria) {
    throw new Error("Erreur interne : critère écarté sans erreur signalée.");
  }
  return { valid: true, scenario: { id, prompt, criteria } };
}
