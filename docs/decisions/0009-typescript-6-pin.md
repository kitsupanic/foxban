# 0009 — Pin TypeScript to ^6 (not 7) at the workspace root

## Status

Accepted

## Context

TypeScript 7 is the native Go port. It ships no `lib/tsserver.js`, so `typescript-language-server` fails on initialize ("provides no tsserver.js"), which breaks LSP auto-detection in editors and agent harnesses. TS 7's built-in `--lsp` mode is not wired into that tooling.

## Decision

The root devDependency `typescript` is pinned to `^6.0.3`, so `typescript-language-server` works. All packages typecheck the same under 6 and 7.

## Consequences

The repo stays on the JS-based `tsc`. The pin lifts once editors and harnesses launch `tsgo --lsp` directly. Rejected: TS 7 without `typescript-language-server`, which leaves LSP clients that expect `tsserver.js` without a language server.
