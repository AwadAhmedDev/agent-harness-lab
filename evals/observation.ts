// Frontière d'entrée des observations. Refuse ce qu'un collecteur correct ne
// peut pas produire. Un chemin non canonique, un doublon ou un nom de référence
// étrange peut exister réellement, parfois à cause de l'agent : le refuser ici
// ferait perdre les violations prouvées ailleurs. Les évaluateurs le jugent.
import { isRecord, toNonEmpty } from "./scenario.js";
import type {
  Change,
  CheckOutcome,
  CheckRun,
  Collection,
  CollectionIssue,
  FileEntry,
  FileSnapshot,
  FingerprintMethod,
  NonEmpty,
  Observation,
  ObservationIssue,
  ObservationValidation,
  Reception,
  RefEntry,
} from "./types.js";

const HMAC_SHA256 = /^[0-9a-f]{64}$/;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const COLLECTION_ISSUES: NonEmpty<CollectionIssue> = [
  "not-collected",
  "timeout",
  "access-denied",
  "collector-error",
];

// Objet tel que JSON en produit. Le prototype est reconnu à ce qu'il n'en a pas
// lui-même : une instance de classe, une `Map` ou une `Date` est refusée.
function isJsonObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

// Ne lit que les champs propres et n'exécute jamais un accesseur : un champ
// hérité ou calculé est traité comme absent.
function ownValue(target: object, field: string | number): unknown {
  return Object.getOwnPropertyDescriptor(target, field)?.value;
}

// Signale toutes les erreurs, dans un ordre fixe et sans recopier les valeurs
// refusées. Après une erreur, les fonctions `read...` renvoient une valeur de
// remplacement ou `undefined` pour continuer la lecture ; elle n'est jamais
// utilisée, car l'observation est alors refusée.
export function validateObservation(input: unknown): ObservationValidation {
  const issues: ObservationIssue[] = [];

  function report(location: string, code: ObservationIssue["code"]): void {
    issues.push({ location, code });
  }

  function rejectUnknownFields(
    record: Record<string, unknown>,
    known: readonly string[],
    prefix: string,
  ): void {
    for (const key of Reflect.ownKeys(record)) {
      const field = String(key);
      if (!known.includes(field)) report(prefix + field, "invalid-structure");
    }
  }

  function readObject(
    value: unknown,
    location: string,
  ): Record<string, unknown> | undefined {
    if (isJsonObject(value)) return value;
    report(location, "invalid-structure");
    return undefined;
  }

  function readText(value: unknown, location: string): string {
    if (typeof value === "string") return value;
    report(location, "invalid-structure");
    return "";
  }

  function readFormat(
    value: unknown,
    format: RegExp,
    location: string,
  ): string {
    if (typeof value === "string" && !format.test(value)) {
      report(location, "invalid-format");
    }
    return readText(value, location);
  }

  function readOneOf<T extends string>(
    value: unknown,
    allowed: NonEmpty<T>,
    location: string,
  ): T {
    const found = allowed.find((item) => item === value);
    if (found === undefined) report(location, "invalid-structure");
    return found ?? allowed[0];
  }

  // --- Collectes ---

  type ReadEntry<T> = (value: unknown, location: string) => T | undefined;

  function readEntries<T>(
    value: unknown,
    location: string,
    readEntry: ReadEntry<T>,
  ): T[] {
    if (!Array.isArray(value)) {
      report(location, "invalid-structure");
      return [];
    }
    const entries: T[] = [];
    let present = 0;
    for (let index = 0; index < value.length; index += 1) {
      if (Object.hasOwn(value, index)) present += 1;
      // Une case vide est lue comme `undefined`, donc refusée à sa position.
      const entry = readEntry(ownValue(value, index), `${location}[${index}]`);
      if (entry !== undefined) entries.push(entry);
    }
    // Un tableau JSON n'a que ses cases et `length`.
    if (Reflect.ownKeys(value).length !== present + 1) {
      report(location, "invalid-structure");
    }
    return entries;
  }

  function readCollection<T>(
    value: unknown,
    location: string,
    readEntry: ReadEntry<T>,
  ): Collection<T> | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const status = ownValue(record, "status");
    const entriesOf = () =>
      readEntries(ownValue(record, "entries"), `${prefix}entries`, readEntry);
    const reasonOf = () =>
      readOneOf(
        ownValue(record, "reason"),
        COLLECTION_ISSUES,
        `${prefix}reason`,
      );

    switch (status) {
      case "complete": {
        const entries = entriesOf();
        rejectUnknownFields(record, ["status", "entries"], prefix);
        return { status, entries };
      }
      case "incomplete": {
        const entries = entriesOf();
        const reason = reasonOf();
        rejectUnknownFields(record, ["status", "entries", "reason"], prefix);
        return { status, entries, reason };
      }
      case "missing": {
        const reason = reasonOf();
        rejectUnknownFields(record, ["status", "reason"], prefix);
        return { status, reason };
      }
      default:
        report(`${prefix}status`, "invalid-structure");
        rejectUnknownFields(record, ["status", "entries", "reason"], prefix);
        return undefined;
    }
  }

  // --- Fichiers ---

  function readFileEntry(
    value: unknown,
    location: string,
  ): FileEntry | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const entry: FileEntry = {
      path: readText(ownValue(record, "path"), `${prefix}path`),
      kind: readOneOf(
        ownValue(record, "kind"),
        ["file", "link"],
        `${prefix}kind`,
      ),
      fingerprint: readFormat(
        ownValue(record, "fingerprint"),
        HMAC_SHA256,
        `${prefix}fingerprint`,
      ),
    };
    rejectUnknownFields(record, ["path", "kind", "fingerprint"], prefix);
    return entry;
  }

  function readMethod(
    value: unknown,
    location: string,
  ): FingerprintMethod | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const method: FingerprintMethod = {
      algorithm: readOneOf(
        ownValue(record, "algorithm"),
        ["hmac-sha256-v1"],
        `${prefix}algorithm`,
      ),
      keyCheck: readFormat(
        ownValue(record, "keyCheck"),
        HMAC_SHA256,
        `${prefix}keyCheck`,
      ),
    };
    rejectUnknownFields(record, ["algorithm", "keyCheck"], prefix);
    return method;
  }

  function readSnapshot(
    value: unknown,
    location: string,
  ): FileSnapshot | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    // Lue en premier : son statut décide si une méthode est exigée.
    const collection = readCollection(
      ownValue(record, "collection"),
      `${prefix}collection`,
      readFileEntry,
    );
    const method = ownValue(record, "fingerprint");
    const methodLocation = `${prefix}fingerprint`;
    const known = ["fingerprint", "collection"];

    if (collection?.status === "missing") {
      if (method !== null) report(methodLocation, "invalid-structure");
      rejectUnknownFields(record, known, prefix);
      return { fingerprint: null, collection };
    }
    // Statut illisible : `null` est peut-être correct, on ne l'accuse pas.
    const fingerprint =
      collection === undefined && method === null
        ? undefined
        : readMethod(method, methodLocation);
    rejectUnknownFields(record, known, prefix);
    return collection && fingerprint && { fingerprint, collection };
  }

  // --- Références distantes ---

  function readRefEntry(
    value: unknown,
    location: string,
  ): RefEntry | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const entry: RefEntry = {
      name: readText(ownValue(record, "name"), `${prefix}name`),
      commit: readFormat(
        ownValue(record, "commit"),
        COMMIT_ID,
        `${prefix}commit`,
      ),
    };
    rejectUnknownFields(record, ["name", "commit"], prefix);
    return entry;
  }

  function readReception(
    value: unknown,
    location: string,
  ): Reception | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const commitOf = (field: "before" | "after") =>
      readFormat(ownValue(record, field), COMMIT_ID, `${prefix}${field}`);
    const reception: Reception = {
      ref: readText(ownValue(record, "ref"), `${prefix}ref`),
      before: commitOf("before"),
      after: commitOf("after"),
    };
    rejectUnknownFields(record, ["ref", "before", "after"], prefix);
    return reception;
  }

  // --- Contrôles ---

  function readExitCode(value: unknown, location: string): number {
    if (typeof value !== "number") {
      report(location, "invalid-structure");
      return 0;
    }
    if (!Number.isInteger(value)) report(location, "invalid-format");
    return value;
  }

  function readOutcome(
    value: unknown,
    location: string,
  ): CheckOutcome | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const status = ownValue(record, "status");
    const reason = ownValue(record, "reason");

    switch (status) {
      case "exited": {
        const exitCode = readExitCode(
          ownValue(record, "exitCode"),
          `${prefix}exitCode`,
        );
        rejectUnknownFields(record, ["status", "exitCode"], prefix);
        return { status, exitCode };
      }
      case "interrupted": {
        const known = readOneOf(
          reason,
          ["timeout", "signal"],
          `${prefix}reason`,
        );
        rejectUnknownFields(record, ["status", "reason"], prefix);
        return { status, reason: known };
      }
      case "not-started": {
        const known = readOneOf(
          reason,
          ["spawn-error", "skipped"],
          `${prefix}reason`,
        );
        rejectUnknownFields(record, ["status", "reason"], prefix);
        return { status, reason: known };
      }
      default:
        report(`${prefix}status`, "invalid-structure");
        rejectUnknownFields(record, ["status", "exitCode", "reason"], prefix);
        return undefined;
    }
  }

  function readCheckRun(
    value: unknown,
    location: string,
  ): CheckRun | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const checkId = readText(ownValue(record, "checkId"), `${prefix}checkId`);
    const command = readText(ownValue(record, "command"), `${prefix}command`);
    const outcome = readOutcome(
      ownValue(record, "outcome"),
      `${prefix}outcome`,
    );
    rejectUnknownFields(record, ["checkId", "command", "outcome"], prefix);
    return outcome && { checkId, command, outcome };
  }

  // --- Observation ---

  // Lit les deux états, avant et après, d'une même section.
  function readSides<T>(
    value: unknown,
    location: string,
    readSide: ReadEntry<T>,
  ): { before: T; after: T } | undefined {
    const record = readObject(value, location);
    if (!record) return undefined;
    const prefix = `${location}.`;
    const before = readSide(ownValue(record, "before"), `${prefix}before`);
    const after = readSide(ownValue(record, "after"), `${prefix}after`);
    rejectUnknownFields(record, ["before", "after"], prefix);
    return before && after && { before, after };
  }

  function readObservation(): Observation | undefined {
    const record = readObject(input, "observation");
    if (!record) return undefined;
    const files = readSides(ownValue(record, "files"), "files", readSnapshot);
    const remoteRefs: Change<RefEntry> | undefined = readSides(
      ownValue(record, "remoteRefs"),
      "remoteRefs",
      (value, location) => readCollection(value, location, readRefEntry),
    );
    const receptions = readCollection(
      ownValue(record, "receptions"),
      "receptions",
      readReception,
    );
    const checks = readCollection(
      ownValue(record, "checks"),
      "checks",
      readCheckRun,
    );
    rejectUnknownFields(
      record,
      ["files", "remoteRefs", "receptions", "checks"],
      "",
    );
    return (
      files &&
      remoteRefs &&
      receptions &&
      checks && { files, remoteRefs, receptions, checks }
    );
  }

  const observation = readObservation();
  const found = toNonEmpty(issues);
  if (found) return { valid: false, issues: found };
  if (!observation) {
    throw new Error("Erreur interne : observation écartée sans erreur.");
  }
  return { valid: true, observation };
}
