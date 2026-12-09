# 0008 — Session-cookie auth

## Status

Accepted

## Context

Invited users of one instance need to log in; nothing more.

## Decision

Email+password, plus sign-in with the instance GitHub App by GitHub's numeric user id (an invite is still needed to sign up, and GitHub sign-in never makes an Admin). Either way the result is a session cookie, with sessions stored in D1. A session row's id is the SHA-256 of the cookie value, never the value itself, so a read of D1 (a backup, a restore) yields no usable cookie; the cookie is 256 random bits, so no salt is needed. Middleware checks session + board membership before any DO access.

## Consequences

Auth stays a thin middleware layer, at one SHA-256 per authenticated request. Rejected: third-party OAuth identity providers. GitHub sign-in reuses the instance's GitHub App (ADR 0018); accounts are never linked to it by email, which would let whoever controls that address on GitHub take the account over.
