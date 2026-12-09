# 0023 — Prettier formats all code and docs

## Status

Accepted

## Context

Outside pull requests would each bring their own style, and reviews would argue about whitespace.

## Decision

- Prettier 3 formats TypeScript, TSX, JavaScript, CSS, JSON and Markdown. Config is `.prettierrc.json`: `printWidth` 120 (the code already ran long), `proseWrap: "preserve"` so Markdown paragraphs keep their line breaks. Everything else is Prettier's default.
- `.prettierignore` skips the lockfile, SQL migrations and generated files. Prettier also skips what `.gitignore` skips.
- `pnpm format` writes; `pnpm format:check` checks. CI runs `pnpm format:check` (ADR 0022).
- No ESLint: `strict` TypeScript and the tests catch what matters.

## Consequences

Contributors run `pnpm format` before a pull request, or let their editor format on save. Style is not a review topic.
