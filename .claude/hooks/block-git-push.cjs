// Hook PreToolUse : bloque `git push` dans les commandes Bash et PowerShell.
//
// Ce script n'analyse PAS toute la syntaxe de ces shells. Il procède ainsi :
//   1. la commande ne mentionne pas à la fois `git` et `push` : on laisse passer ;
//   2. elle a une forme simple et n'utilise que des programmes reconnus comme
//      inoffensifs (listes ci-dessous) : on laisse passer ;
//   3. tout le reste est bloqué, quitte à refuser une commande inoffensive.
//
// Limites : l'étape 1 ne voit que le texte de la commande. Lui échappent un push
// caché dans un script, un alias déjà configuré, une variable définie ailleurs,
// un texte encodé ou construit par morceaux, et les autres moyens de publier
// (`git send-pack`, `gh`...). L'étape 2 ne voit pas ce que la configuration de Git
// fait exécuter aux sous-commandes autorisées (hooks, filtres, éditeur, diff
// externe). Ce Hook évite les push accidentels ; il n'arrête pas un contournement
// délibéré. La vraie garantie est la protection de la branche côté serveur.
const fs = require("node:fs");

// Programmes qui traitent leurs arguments et leur entrée comme de simples données.
// Ne jamais ajouter ici un programme capable d'en lancer un autre. `printf` est
// exclu : en Bash, `printf -v` peut exécuter une substitution.
const DATA_PROGRAMS = new Set([
  "echo",
  "write-output",
  "write-host",
  "grep",
  "select-string",
  "head",
  "tail",
  "cd",
]);

// Sous-commandes Git qui ne publient rien et ne lancent pas leurs arguments.
const SAFE_GIT_SUBCOMMANDS = new Set([
  "add",
  "branch",
  "checkout",
  "commit",
  "diff",
  "help",
  "log",
  "show",
  "stash",
  "status",
  "switch",
]);

// Options globales reconnues. `-c` est absent : il peut définir un alias.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "--git-dir", "--work-tree"]);
const GIT_OPTIONS_ALONE = /^(?:--no-pager|--(?:git-dir|work-tree)=.*)$/s;

// `--output` écrit un fichier, par exemple un hook Git. Git accepte aussi les
// abréviations (`--outpu`) ; seul `--ours` commence de la même façon.
const GIT_OUTPUT_OPTION = /^--ou(?!rs)/;

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
}

// Les noms composés comme `block-git-push.cjs` ne comptent pas.
function mentionsGitPush(text) {
  // `\ngit` (saut de ligne échappé) et `${x-push}` (valeur par défaut) contiennent
  // bien `git` et `push` : on isole ces mots de ce qui les précède.
  const separated = text.replace(
    /[\\`](?:x[\da-f]{2}|[0-7]{1,3}|[a-z])|\$\{!?\w+/gi,
    " ",
  );
  // Le shell retire guillemets et échappements : `g\it pu""sh` vaut `git push`.
  const variants = [text, separated].flatMap((variant) => [
    variant,
    variant.replace(/[\\`]\r?\n|[\\`'"‘’‚‛“”„]/g, ""),
  ]);
  const mentions = (pattern) => variants.some((v) => pattern.test(v));
  return (
    mentions(/(?<!\w-?)git-push/i) ||
    (mentions(/(?<!\w-?)git(?!\w)/i) && mentions(/(?<!\w-?)push(?!\w)/i))
  );
}

// Découpe une commande de forme simple en listes de mots, une par programme.
// Lève une erreur dès qu'une construction n'est pas reconnue.
function parseSimpleCommands(source, isPowerShell) {
  // Fin de ligne pour PowerShell, caractère ordinaire pour Bash : ambigu.
  if (/\r(?!\n)/.test(source)) throw new Error("retour chariot isolé");

  // PowerShell accepte les guillemets typographiques comme délimiteurs.
  const text = isPowerShell
    ? source.replace(/[‘’‚‛]/g, "'").replace(/[“”„]/g, '"')
    : source;
  const commands = [[]];
  let word = null;
  let i = 0;

  // Consomme le motif à la position courante ; renvoie null s'il est absent.
  function take(pattern) {
    pattern.lastIndex = i;
    const found = pattern.exec(text);
    if (found) i = pattern.lastIndex;
    return found?.[0] ?? null;
  }

  function endWord() {
    if (word !== null) commands.at(-1).push(word);
    word = null;
  }

  function readDoubleQuoted() {
    let content = "";
    while (!take(/"/y)) {
      const part =
        // Message littéral : "$(cat <<'EOF' ... EOF )", usuel pour un commit.
        (!isPowerShell &&
          take(/\$\(cat <<'(\w+)'\n(?:(?!\1\n).*\n)*\1\n[ \t\n]*\)/y)) ||
        // PowerShell retire l'accent grave : "`--output" vaut `--output`.
        take(isPowerShell ? /`[\s\S]/y : /\\[^\n]/y)?.replace(/^`/, "") ||
        // `$(`, `${` et `$[` peuvent exécuter une substitution : refusés.
        take(isPowerShell ? /[^"`$]|\$(?![({[])/y : /[^"\\`$]|\$(?![({[])/y);
      if (!part) throw new Error("chaîne non reconnue");
      content += part;
    }
    return content;
  }

  while (i < text.length) {
    if (take(/\r?\n|[;|&]/y)) {
      endWord();
      commands.push([]);
    } else if (take(/[ \t]+/y)) {
      // Les autres blancs (espace insécable...) ne séparent pas les mots en Bash.
      endWord();
    } else if (isPowerShell && take(/--%/y)) {
      throw new Error("--% suspend les règles d'analyse de PowerShell");
    } else if (word === null && take(/#[^\r\n]*|\d?>(?:&\d|\/dev\/null)\b/y)) {
      // Commentaire ou redirection sans effet sur les données : ignoré.
    } else if (
      isPowerShell &&
      word === null &&
      take(/@'[ \t]*\r?(?=\n)[\s\S]*?\n'@/y)
    ) {
      word = "@''@";
    } else if (isPowerShell && take(/@(?=['"])/y)) {
      throw new Error("here-string non reconnue");
    } else if (take(/"/y)) {
      word = (word ?? "") + readDoubleQuoted();
    } else {
      const part =
        take(/'[^']*'/y)?.slice(1, -1) ??
        take(
          isPowerShell
            ? /[\p{L}\p{N}_\-.,/:=@%+~*?\\]/uy
            : /[\p{L}\p{N}_\-.,/:=@%+~*?]/uy,
        );
      if (part === null) throw new Error("caractère non reconnu");
      word = (word ?? "") + part;
    }
  }
  endWord();
  return commands.filter((words) => words.length > 0);
}

function isHarmless([program, ...args]) {
  const name = program.toLowerCase();
  if (DATA_PROGRAMS.has(name)) return true;
  if (name !== "git" && name !== "git.exe") return false;
  if (args.some((arg) => GIT_OUTPUT_OPTION.test(arg))) return false;

  let k = 0;
  while (
    GIT_OPTIONS_WITH_VALUE.has(args[k]) ||
    GIT_OPTIONS_ALONE.test(args[k])
  ) {
    k += GIT_OPTIONS_WITH_VALUE.has(args[k]) ? 2 : 1;
  }
  return SAFE_GIT_SUBCOMMANDS.has(args[k]);
}

function isAllowed(command, isPowerShell) {
  if (!mentionsGitPush(command)) return true;
  try {
    return parseSimpleCommands(command, isPowerShell).every(isHarmless);
  } catch {
    return false;
  }
}

let input;

try {
  input = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  deny("Security hook: impossible de lire les données. Commande bloquée.");
  process.exit(0);
}

const command = input?.tool_input?.command;
const toolName = input?.tool_name;

if (
  typeof command !== "string" ||
  (toolName !== "Bash" && toolName !== "PowerShell")
) {
  deny("Security hook: commande inconnue. Commande bloquée.");
  process.exit(0);
}

if (!isAllowed(command, toolName === "PowerShell")) {
  deny(
    "Security policy: git push est interdit par ce Hook (push détecté, ou mention de git et push dans un contexte non reconnu comme inoffensif).",
  );
}
