# 0001 — Cloudflare over GCP

## Status

Accepted

## Context

Hosting for a low-traffic, self-hosted tool used by a small team. Cost matters more than scale.

## Decision

Host on Cloudflare: Workers for the API, Durable Objects for real-time board state, D1 for global data. Deploy via Wrangler (Workers static assets or Pages for the SPA).

## Consequences

Free/cheap tier fits the traffic profile. Rejected: Cloud SQL / GCP — cost is disproportionate for a small-team tool.
