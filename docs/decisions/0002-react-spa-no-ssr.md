# 0002 — React SPA, no SSR

## Status

Accepted

## Context

An app used only after sign-in; no SEO or public pages. Frontend framework needed for an interactive board UI.

## Decision

React + Vite as a pure SPA, with TanStack Router and TanStack Query.

## Consequences

Simple build and deploy; no server rendering pipeline. Rejected: Angular (the libraries the board relies on, TanStack Router/Query, dnd-kit and react-markdown, are React-first); SSR / TanStack Start (unneeded for an app behind sign-in with no SEO).
