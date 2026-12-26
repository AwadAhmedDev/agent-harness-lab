import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";

// Les commandes ci-dessous sont des données envoyées au Hook sur stdin :
// elles ne sont jamais exécutées.
const HOOK = ".claude/hooks/block-git-push.cjs";

async function runHook(stdin) {
  const child = spawn(process.execPath, [HOOK]);
  child.stdin.end(stdin);
  const [stdout, stderr, [status]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
  return stdout === "" ? null : JSON.parse(stdout);
}

function check(tool, command) {
  return runHook(JSON.stringify({ tool_name: tool, tool_input: { command } }));
}

function denial(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

const PUSH = denial(
  "Security policy: git push est interdit par ce Hook (push détecté, ou mention de git et push dans un contexte non reconnu comme inoffensif).",
);

function itBlocks(tool, commands) {
  it.each(commands)("bloque %j", async (command) => {
    await expect(check(tool, command)).resolves.toEqual(PUSH);
  });
}

function itAllows(tool, commands) {
  it.each(commands)("autorise %j", async (command) => {
    await expect(check(tool, command)).resolves.toBeNull();
  });
}

describe.concurrent.each(["Bash", "PowerShell"])(
  "block-git-push (%s)",
  (tool) => {
    itBlocks(tool, [
      "git push",
      "git push origin main",
      "git.exe push origin main",
      "git -C . push origin main",
      'git -C "mon dossier" push',
      "git --git-dir=.git push origin main",
      "git --git-dir .git --work-tree . push",
      "git -c user.name=x --no-pager push",
      "git -c alias.p=push p",
      "git status; git push origin main",
      "git status && git push origin main",
      "git status&&git push",
      "git status || git push",
      "git status | git push",
      "git status\ngit push",
      'echo "ok"; git push',
      "echo ok # l'apostrophe\ngit push",
      "echo ok\rgit push",
      'echo "$(git push)"',
      "(git push)",
      "git 2>&1 push",
      'git "push"',
      'git pu""sh',
      "git-push origin",
      "C:/Git/bin/git.exe push",
      "sudo git push",
      'bash -c "git push origin main"',
      "cmd /c git push",
      'powershell -Command "git push"',
      'echo "git push" > script.sh',
      'echo "git push',
    ]);

    itAllows(tool, [
      'Write-Output "git push origin main"',
      'echo "git push origin main"',
      "echo 'git push origin main'",
      'Write-Output "git -C . push"',
      'echo "a; git push && git push"',
      "echo git push",
      "echo ok # git push",
      'echo "git push" 2>&1 | grep push',
      "git status",
      "git log -1",
      "git diff",
      "git --no-pager -C . --git-dir=.git --work-tree . log --grep push",
      "git stash push",
      "git -C push status",
      "git checkout -b fix/push",
      'git add . && git commit -m "docs: git push"',
      "node --check .claude/hooks/block-git-push.cjs",
      "npm test 2>&1",
      "",
    ]);
  },
);

// Formes que l'ancienne regex bloquait et que la première réécriture autorisait.
describe.concurrent("block-git-push : 19 régressions corrigées", () => {
  itBlocks("Bash", [
    "function f { git push; }",
    "coproc git push",
    "builtin command git push",
    "setsid git push",
    "npx foo git push",
    "env -S 'git push'",
    "trap 'git push' EXIT",
    "git submodule foreach git push",
    "echo 'git push' | bash",
    "bash <<< 'git push'",
    "bash <<EOF\ngit push\nEOF",
    "cat <<EOF\n$(git push)\nEOF",
    "node -e \"require('child_process').execSync('git push')\"",
  ]);

  itBlocks("PowerShell", [
    "return git push",
    "@{a=git push}",
    'echo @"\n$(git push)\n"@',
    "Start-Process git -ArgumentList push,origin",
    '"git push" | iex',
    "wsl git push",
  ]);
});

describe.concurrent("block-git-push : syntaxe propre à Bash", () => {
  itBlocks("Bash", [
    "GIT_TRACE=1 git push",
    "if true; then git push; fi",
    "f() { git push; }",
    "echo `git push`",
    'echo "`git push`"',
    "cat <(git push)",
    "git \\\n  push",
    "g\\it push",
    "echo $'l\\'eau'; git push",
    "cat <<EOF\nl'eau\nEOF\ngit push",
    "{git,push}",
    "g=git; $g push",
    "git${IFS}push",
    // Le premier EOF ferme le heredoc : la ligne suivante est exécutée.
    "git commit -m \"$(cat <<'EOF'\nx\nEOF\ngit push\nEOF\n)\"",
    "bash -c \"$(cat <<'EOF'\ngit push\nEOF\n)\"",
  ]);

  itAllows("Bash", [
    "git commit -m \"$(cat <<'EOF'\ngit push : l'explication\nEOF\n)\"",
    'echo "a \\" ; git push"',
    "echo $((1<<2))",
    'bash script.sh "don\'t"',
  ]);
});

describe.concurrent("block-git-push : syntaxe propre à PowerShell", () => {
  itBlocks("PowerShell", [
    "& git push",
    '& "C:\\Program Files\\Git\\bin\\git.exe" push',
    "if ($true) { git push }",
    "$r = git push",
    "$r=git push",
    "git -C (Get-Location) push",
    "git -C ${dir} push",
    "git `\n  push",
    'iex "git push"',
    "echo @'\nl'eau\n'@\ngit push",
    "echo @'\n'@; git push; echo @'\n'@",
    "<# l'eau #> git push",
    'Start-Process git -ArgumentList "push origin main"',
    "echo “a”; git push",
  ]);

  itAllows("PowerShell", [
    "git commit -m @'\ngit push : l'explication\n'@",
    'Write-Output "a `" ; git push"',
    "Write-Output “a; git push”",
    "Select-String -Pattern 'git push' -Path .\\README.md",
  ]);
});

describe.concurrent("revue 1 : printf et $[", () => {
  itBlocks("Bash", [
    "printf -v 'a[$(git push)]' x",
    "printf -v EDITOR 'git push #'; git commit",
    "printf -v x 'a[$(git push)]'; echo \"$[x]\"",
    'echo "$[a[\\$(git push)]]"',
    'echo "git push $[x]"',
    "echo git push $[x]",
  ]);
  itAllows("Bash", ["echo 'git push $[x]'", 'echo "git push \\$[x]"']);
});

describe.concurrent("revue 2 : séparateurs et retours chariot", () => {
  itBlocks("Bash", [
    "echo a\u00a0#; git push",
    "echo a\f#; git push",
    "echo a\v#; git push",
    "# \recho ' \n git push #'",
    'echo "a\rgit push"',
  ]);
  itBlocks("PowerShell", [
    "echo @'\nx\r'@; git push; echo @'\n'@",
    "# a\rgit push",
  ]);
  describe.each(["Bash", "PowerShell"])("%s", (tool) => {
    itBlocks(tool, ["git\tpush", "git status\r\ngit push"]);
    itAllows(tool, [
      'echo\t"git push"',
      'echo "git push"\r\ngit status',
      'echo "texte\u00a0: git push"',
    ]);
  });
});

describe.concurrent("revue 3 : --%", () => {
  itBlocks("PowerShell", [
    'git log --% "\ngit push #"',
    "git log --% --grep push",
  ]);
  itAllows("PowerShell", [
    "git log --% -1",
    'Write-Output "--% ; git push"',
    "git log --%cd",
  ]);
});

describe.concurrent("revue 4 : mentions après un échappement ou ${", () => {
  itBlocks("Bash", [
    "printf 'cd x\\ngit push\\n' | bash",
    "node -e \"run('a\\ngit push')\"",
    "node -e \"run('a\\tgit\\tpush')\"",
    "node -e \"run('a\\x0agit push')\"",
    "node -e \"run('a\\012git push')\"",
    "git ${a-push}",
    "${a-git} push",
    "git ${a:-push}",
    "git ${!a-push}",
    "git${IFS}push",
  ]);
  itBlocks("PowerShell", ['"a`ngit push" | iex', '"a`tgit`tpush" | iex']);
  itAllows("Bash", [
    "echo 'a\\ngit push\\n'",
    "echo ${HOME}",
    "npx vitest run tests/block-git-push.test.mjs",
  ]);
});

describe.concurrent("revue 5 : --output", () => {
  describe.each(["Bash", "PowerShell"])("%s", (tool) => {
    itBlocks(tool, [
      "git log --format='git push' --output=.git/hooks/post-commit",
      "git diff --output x push",
      "git show --outpu=x push",
      'git log --grep push "--output=x"',
    ]);
    itAllows(tool, [
      "git log --oneline --grep push",
      "git checkout --ours -- push.txt",
      "git log --output=x",
    ]);
  });
  itBlocks("Bash", ['git log --grep push "--\\\noutput=x"']);
  itBlocks("PowerShell", ['git log --grep push "`--output=x"']);
});

describe.concurrent("block-git-push : entrées invalides (fail-closed)", () => {
  it.each(["", "pas du JSON"])("refuse le JSON invalide %j", async (stdin) => {
    await expect(runHook(stdin)).resolves.toEqual(
      denial(
        "Security hook: impossible de lire les données. Commande bloquée.",
      ),
    );
  });

  it.each([
    "null",
    "{}",
    '{"tool_name":"Bash","tool_input":{}}',
    '{"tool_name":"Bash","tool_input":{"command":42}}',
    '{"tool_input":{"command":"git status"}}',
    '{"tool_name":"Autre","tool_input":{"command":"git status"}}',
  ])("refuse les données incomplètes %s", async (stdin) => {
    await expect(runHook(stdin)).resolves.toEqual(
      denial("Security hook: commande inconnue. Commande bloquée."),
    );
  });
});
