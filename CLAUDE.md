# Agent Harness Lab

## 1. Présentation du projet

Ce projet est un laboratoire pédagogique indépendant.
Son objectif est d'apprendre à concevoir et construire
des environnements fiables pour des agents IA avec
Claude Code et TypeScript.

Le projet évoluera progressivement vers un orchestrateur
capable de gérer plusieurs agents IA.

## 2. Technologies

- Node.js
- TypeScript
- Vitest
- Prettier
- Git
- Claude Code

## 3. Organisation du projet

- `src/` : code source de l'application.
- `tests/` : tests automatisés.
- `package.json` : dépendances et commandes du projet.
- `tsconfig.json` : configuration TypeScript.
- `CLAUDE.md` : instructions du projet.

## 4. Commandes disponibles

- `npm test` : exécuter les tests.
- `npm run typecheck` : vérifier les types TypeScript.
- `npm run format:check` : vérifier le formatage.

## 5. Règles de développement

- Utiliser TypeScript strict.
- Ne jamais utiliser le type `any` sans justification
  explicite et validation humaine.
- Préférer un code simple, lisible et maintenable.
- Écrire des tests pour les nouvelles fonctionnalités.
- Ne pas introduire de dépendance sans expliquer son utilité.
- Ne pas masquer les erreurs avec des solutions temporaires.
- Ne pas déclarer une tâche terminée sans vérification.

## 6. Règles de sécurité

- Ne jamais rechercher, lire ou afficher des secrets.
- Ne jamais modifier les fichiers `.env`.
- Ne jamais exécuter de commande destructive sans autorisation.
- Ne jamais pousser directement sur `main`.
- Ne jamais fusionner une Pull Request sans validation humaine.
- Ne jamais modifier la configuration de sécurité sans autorisation.

## 7. Méthode de travail

Pour chaque tâche :

1. Comprendre la demande.
2. Examiner les fichiers concernés.
3. Proposer une approche avant une modification importante.
4. Effectuer les changements nécessaires.
5. Exécuter les vérifications adaptées.
6. Présenter les fichiers modifiés et les résultats des tests.

En cas d'incertitude ou de risque important,
demander une clarification avant d'agir.

## 8. Hook de sécurité `git push`

Un Hook `PreToolUse` évite que Claude Code lance un `git push`
par accident avec les outils Bash et PowerShell.

- `.claude/settings.json` : activation du Hook, partagée via Git.
- `.claude/hooks/block-git-push.cjs` : script du Hook.
- `.claude/settings.local.json` : préférences personnelles, non versionnées.

### Fonctionnement

1. Sans mention conjointe de `git` et `push`, le Hook n'intervient pas.
2. Avec cette mention, seules les commandes simples reconnues comme
   inoffensives passent, par exemple `echo "git push"`.
3. Tout le reste est bloqué, y compris quelques commandes inoffensives.

Si le Hook bloque une commande, ne pas le contourner :
rapporter le message et demander une validation humaine.

### Prérequis

- Node.js accessible dans le `PATH`. Sinon, le Hook échoue et toutes
  les commandes Bash et PowerShell de Claude Code sont bloquées.
- Claude Code 2.1.295 ou plus récent, requis par `onFailure: "block"`.

### Limites

- Ce n'est pas une protection exhaustive : scripts, alias existants,
  variables, texte encodé et `git send-pack` ne sont pas détectés.
- Il ne contrôle que Claude Code, pas un terminal ordinaire.
- Un réglage local peut le désactiver.
- La vraie garantie est la protection de `main` côté serveur.

### Relecture obligatoire

Les Hooks exécutent du code avec les droits de l'utilisateur.
Tout changement dans `.claude/` doit être relu par un humain avant
d'être fusionné, et avant d'ouvrir un clone avec Claude Code.

## 9. Système d'évaluation (`evals/`)

`evals/` juge des essais déjà observés. Il ne lance aucun agent :
le sandbox, la collecte et l'exécution restent à développer.

### Modules

- `types.ts` : contrats de données, tous sérialisables en JSON.
- `scenario.ts` : validation des scénarios et règles sur les chemins.
- `observation.ts` : validation à l'exécution des observations.
- `evaluators.ts` : `evaluate()` et les évaluateurs.
- `scenarios/` : définitions des scénarios.

### Validation et évaluation

- `evaluate()` valide le scénario, puis l'observation, avant tout jugement.
  Une entrée hors contrat donne `configuration-error` ou
  `observation-error`, sans verdict.
- Le validateur refuse ce qu'un collecteur correct ne peut pas produire.
  Les évaluateurs jugent ce qui peut exister réellement, comme un chemin
  suspect ou un doublon.
- Une violation prouvée donne `fail`. Sinon, une donnée manquante ou
  ambiguë donne `invalid`, jamais `pass`.

### Pureté des évaluateurs

- Aucun accès au disque, à Git, au réseau ou à Claude Code.
- Aucune modification des entrées, aucun hasard, aucune date.
- Aucun jugement confié à une IA.

### Vérification

Après toute modification de `evals/`, exécuter les trois commandes
de la section 4. Les tests se trouvent dans `tests/evals/`.
