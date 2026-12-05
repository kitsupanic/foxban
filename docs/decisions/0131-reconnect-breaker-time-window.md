# 0131 — The reconnect breaker waits out a 30-second window

## Status
Accepted — 2026-12-05; amends 0045.

## Context
0045 stops a board or presence socket after three unsynchronized failures, so a client a server keeps refusing does not keep hammering it. The delay before a retry doubles from 500 ms (jittered 0.5–1.5×), so the retries after the first two failures waited 0.25–0.75 s and 0.5–1.5 s: a lost network spent the budget, and stopped the socket, within about two seconds, and the 8 s cap was never reached. A phone in a tunnel lost its board for good. After the stop only the browser's `online` event, the tab becoming visible or a manual Retry restart the socket, and a phone that keeps its screen on fires none of them when the signal returns. The stop also fails every upload still waiting for its `attachment.create` confirmation.

## Decision
- A failure stops the loop only when it is the third or later AND the run of failures began at least 30 s ago (`RECONNECT_GIVE_UP_MS`). Until then the loop retries with the same exponential backoff, which now reaches its 8 s cap.
- The run begins at the first failure after the budget was last reset: a snapshot held for 10 s (`STABLE_CONNECTION_MS`, unchanged), a manual Retry, a network-return restart, a new loop. That is when the socket last held a stable snapshot, or when the loop started. A snapshot followed by a quick close does not restart it, so a server that accepts every socket and drops it still stops.
- A retry still waiting out its backoff runs at once when the window fires `online` or the document becomes visible, so a network that returns inside the window is not left waiting up to 12 s (8 s × 1.5) for the next attempt. It is the same run of failures: the budget and `failingSince` are kept. A socket already connecting or open is left alone, so repeated events open at most one socket.
- `planBoardReconnect` stays pure: each socket passes its clock (`now`) and the run's start (`failingSince`) in and keeps the start it gets back, as it keeps `attempt` and `failures`. The board socket and presence call it alike.
- Unchanged: 4011 (session revoked) stops at once; 4010 (access changing) and a `pending` access probe are free and poll every 2 s; the client's own 4000 resync is free. A transition no read confirms (probe `unknown`, e.g. offline) is still charged; once its budget is spent it goes on as a transport failure under the same window instead of stopping.

## Consequences
- A network loss shorter than about 30 s shows no **Could not connect.** and fails no upload. A longer one stops the loop as before, and `online`, visibility and Retry still restart it.
- A server that keeps refusing costs about eight attempts per client over 31–36 s (seven to eleven, with the jitter) instead of three over two seconds. The browser reports a refused upgrade (409 for an outdated client, 401 for an ended session) as 1006, like a lost network, so those wait out the window too; the Worker answers them before the Durable Object is reached. A socket dropped right after its snapshot still costs a snapshot read per attempt, so the storm 0045 bounded stays bounded, at about eight reads per client instead of three.
- Rejected: a larger budget with no clock, which failures that fast still spend in seconds; and charging failures only while `navigator.onLine` is true, which stays true on a network with no route out.
