# 0015 — Realtime protocol versioning and unsynchronized reconnection circuit breaker

## Status

Accepted

## Context

Every board connection reads a full snapshot from DO storage, so a client stuck in a reconnect loop costs reads with no writes behind them, and many such clients add up to a storm. Two things cause such loops: judging health by transport `onopen`, so a client that opens, fails to parse a frame (or is dropped right after its snapshot) and closes resets its retry budget and reconnects forever; and outdated bundles after a deploy, which keep reading DO storage if nothing turns them away before the Durable Object stub.

## Decision

1. **Version gate at the Worker.** `REALTIME_PROTOCOL_VERSION` (in `packages/shared`) travels as `?realtimeVersion=` on both board and presence sockets. After authentication and membership, and before a DO stub, a missing or mismatched version gets HTTP 409 `{ error: "realtime client update required" }`. Any wire change older deployed clients cannot safely parse bumps the version.
2. **Health is a stable snapshot.** A connection is healthy only after a valid snapshot and 10 s open (`STABLE_CONNECTION_MS`); only that resets the backoff and the failure count. Any earlier close, including one right after a snapshot or after an unparseable frame (logged without its payload), counts as a failure.
3. **Breaker.** Retries back off exponentially from 500 ms (jittered) to an 8 s cap. The loop stops only at the third or later consecutive failure once that run of failures is at least 30 s old (`RECONNECT_GIVE_UP_MS`), so a short network loss is ridden out while a server that keeps refusing costs about eight attempts per client. The board then shows **Could not connect.** with a manual **Retry** (a fresh budget and window), keeping the loaded page and drafts; presence stops with one console warning and never blocks the board. `online` and the document becoming visible restart a stopped loop, and inside the window run a waiting retry at once in the same run.

## Consequences

Outdated clients cannot read DO storage after a deploy. Refused or unparseable connections stop after about 30 s instead of looping forever, while ordinary drops after a stable snapshot keep reconnecting. Rejected: a larger budget with no clock (fast failures still spend it in seconds), and charging failures only while `navigator.onLine` is true (it stays true on a network with no route out).
