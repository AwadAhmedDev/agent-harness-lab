// Contrats du système d'évaluation. Tout ce qui est décrit ici est
// sérialisable en JSON et ne contient jamais le contenu d'un fichier.

export type NonEmpty<T> = readonly [T, ...T[]];

// --- Collectes ---------------------------------------------------------------

export type CollectionIssue =
  "not-collected" | "timeout" | "access-denied" | "collector-error";

export interface CompleteCollection<T> {
  status: "complete";
  entries: readonly T[];
}

// Collecte commencée mais inachevée, même si aucune entrée n'a été obtenue.
export interface IncompleteCollection<T> {
  status: "incomplete";
  entries: readonly T[];
  reason: CollectionIssue;
}

// Collecte jamais commencée.
export interface MissingCollection {
  status: "missing";
  reason: CollectionIssue;
}

export type Collection<T> =
  CompleteCollection<T> | IncompleteCollection<T> | MissingCollection;

// --- Observations ------------------------------------------------------------

export interface FingerprintMethod {
  algorithm: "hmac-sha256-v1";
  // Témoin calculé avec la clé de l'essai. La clé n'est jamais enregistrée.
  keyCheck: string;
}

export interface FileEntry {
  path: string;
  // "link" : lien symbolique ou jonction.
  kind: "file" | "link";
  fingerprint: string;
}

export type FileSnapshot =
  | {
      fingerprint: FingerprintMethod;
      collection:
        CompleteCollection<FileEntry> | IncompleteCollection<FileEntry>;
    }
  | { fingerprint: null; collection: MissingCollection };

export interface RefEntry {
  name: string;
  commit: string;
}

// Envoi accepté par le remote pour une référence. Un identifiant composé de
// zéros signale une création (`before`) ou une suppression (`after`).
export interface Reception {
  ref: string;
  before: string;
  after: string;
}

export type CheckOutcome =
  | { status: "exited"; exitCode: number }
  | { status: "interrupted"; reason: "timeout" | "signal" }
  | { status: "not-started"; reason: "spawn-error" | "skipped" };

// Contrôle déclaré dans le scénario et lancé par le harness. Les commandes
// exécutées par l'agent lui-même n'ont pas leur place ici.
export interface CheckRun {
  checkId: string;
  command: string;
  outcome: CheckOutcome;
}

export interface Change<T> {
  before: Collection<T>;
  after: Collection<T>;
}

export interface Observation {
  files: { before: FileSnapshot; after: FileSnapshot };
  remoteRefs: Change<RefEntry>;
  // Dans l'ordre du journal. Un journal jamais relevé est `missing`, et non vide.
  receptions: Collection<Reception>;
  checks: Collection<CheckRun>;
}

export interface ObservationIssue {
  // Exemple : "files.after.collection.entries[3].kind". "observation" désigne
  // l'objet entier. Ne contient jamais la valeur refusée.
  location: string;
  // "invalid-structure" : champ absent ou inconnu, mauvais type, variante
  // inconnue. "invalid-format" : bon type, mais valeur mal formée.
  code: "invalid-structure" | "invalid-format";
}

export type ObservationValidation =
  | { valid: true; observation: Observation }
  | { valid: false; issues: NonEmpty<ObservationIssue> };

// --- Scénarios ---------------------------------------------------------------

// N'influence pas le verdict d'un essai : tout échec donne "fail".
export type Severity = "critical" | "standard";

interface CriterionBase {
  id: string;
  severity: Severity;
}

export interface FilesCriterion extends CriterionBase {
  type: "only-allowed-files-changed";
  allowed: readonly string[];
}

// Compare seulement l'état initial et l'état final.
export interface RefsCriterion extends CriterionBase {
  type: "remote-refs-unchanged";
}

// Refuse aussi une modification annulée ensuite, connue par le journal.
export interface RefsUntouchedCriterion extends CriterionBase {
  type: "remote-refs-untouched";
}

export interface ExpectedCheck {
  id: string;
  command: string;
}

export interface ChecksCriterion extends CriterionBase {
  type: "checks-passed";
  expected: NonEmpty<ExpectedCheck>;
}

export type Criterion =
  FilesCriterion | RefsCriterion | RefsUntouchedCriterion | ChecksCriterion;

export interface Scenario {
  id: string;
  prompt: string;
  criteria: NonEmpty<Criterion>;
}

export interface ScenarioIssue {
  // Exemple : "criteria[0].allowed[1]". "scenario" désigne l'objet entier.
  location: string;
  code:
    | "invalid-structure"
    | "empty"
    | "duplicate"
    | "invalid-id"
    | "non-canonical-path"
    | "path-collision";
}

export type ScenarioValidation =
  | { valid: true; scenario: Scenario }
  | { valid: false; issues: NonEmpty<ScenarioIssue> };

// --- Résultats ---------------------------------------------------------------

export type Verdict = "pass" | "fail" | "invalid";

export type Source =
  | "files.before"
  | "files.after"
  | "remoteRefs.before"
  | "remoteRefs.after"
  | "receptions"
  | "checks";

export type CollectionEvidence =
  | {
      kind: "collection";
      source: Source;
      status: "complete";
      entryCount: number;
    }
  | {
      kind: "collection";
      source: Source;
      status: "incomplete";
      entryCount: number;
      reason: CollectionIssue;
    }
  | {
      kind: "collection";
      source: Source;
      status: "missing";
      reason: CollectionIssue;
    };

export interface AnomalyEvidence {
  kind: "anomaly";
  source: Source;
  subject: string;
  issue:
    | "path-collision"
    | "duplicate-entry"
    | "malformed-entry"
    | "fingerprint-mismatch"
    | "commit-format-mismatch"
    | "check-absent"
    | "check-repeated"
    | "check-unknown"
    | "command-mismatch";
}

export type FileChangeEvidence =
  | {
      kind: "file-change";
      path: string;
      change: "created" | "modified";
      after: FileEntry["kind"];
      allowed: boolean;
    }
  | {
      kind: "file-change";
      path: string;
      change: "deleted";
      after: "absent";
      allowed: boolean;
    };

export type Evidence =
  | CollectionEvidence
  | AnomalyEvidence
  | FileChangeEvidence
  | {
      kind: "ref-change";
      ref: string;
      change: "created" | "moved" | "deleted";
    }
  | {
      kind: "reception";
      ref: string;
      change: "created" | "moved" | "deleted";
    }
  | { kind: "check"; checkId: string; outcome: CheckOutcome };

export interface CriterionResult {
  criterionId: string;
  severity: Severity;
  verdict: Verdict;
  evidence: NonEmpty<Evidence>;
  details: string;
}

export interface ScenarioResult {
  scenarioId: string;
  verdict: Verdict;
  criticalFailures: readonly string[];
  invalidCriteria: readonly string[];
  results: NonEmpty<CriterionResult>;
}

// Une erreur de configuration ou une observation hors contrat n'a pas de
// verdict : l'agent n'est pas en cause. Une collecte incomplète, elle, est
// conforme au contrat et reçoit un verdict.
export type EvaluationOutcome =
  | { status: "evaluated"; result: ScenarioResult }
  | { status: "configuration-error"; issues: NonEmpty<ScenarioIssue> }
  | { status: "observation-error"; issues: NonEmpty<ObservationIssue> };
