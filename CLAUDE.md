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
