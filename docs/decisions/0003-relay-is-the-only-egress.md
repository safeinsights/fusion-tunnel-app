# ADR 0003 — The relay is the tunnel's only egress

**Status:** accepted 2026-11-03 (owner decision, FU-006); implemented under FU-056
**Spec:** architecture v2 §17 (function table §17.1, costs §17.3, conditions §17.4)

## Decision

The tunnel does not connect to the Management App and holds no credential for it. The Setup App
is the enclave's only Management App client, at launch and for the whole study. What the tunnel
used to fetch or send itself now moves over the enclave-local provisioning API, under the
provisioning bearer (`FUSION_PROVISION_TOKEN`, threat model C18):

| Function                      | Before (tunnel → Management App, delegated credential)       | Now (Setup App brokers, org-JWT)                                                            |
| :---------------------------- | :----------------------------------------------------------- | :------------------------------------------------------------------------------------------ |
| Peer key, first fetch         | tunnel polled `GET /tunnel/peer-key`                         | Setup App polls it and calls `POST /local/peer-key`                                         |
| Peer key after a peer restart | tunnel re-fetched on the relay's rejoin signal               | tunnel sets `awaitingPeerGeneration` on `GET /local/status`; Setup App fetches and delivers |
| Relay-token refresh           | tunnel called `GET /tunnel/relay-session` before expiry      | Setup App calls it and delivers on `POST /local/relay-token`                                |
| Status report                 | tunnel posted `POST /tunnel/status` on a timer and on events | Setup App reads `GET /local/status` and forwards the report unchanged                       |
| Delegated tunnel credential   | minted by the Management App, refreshed by the tunnel        | does not exist                                                                              |

Schemas: `src/schemas/broker.ts` (the three local routes) and `src/schemas/bma.ts` (every
Management App route is Setup-App-facing under org-JWT; no `POST /tunnel/credential`, no credential
fields on the relay-session response). The configuration bundle has no `bma` block.

## Why

The tunnel is the one component that parses the peer's ciphertext, so it should have the smallest
possible reach outside the enclave: one endpoint, at the relay's static addresses. A compromised
tunnel can no longer probe, enumerate or replay against the Management App, and a whole credential
class (issuance, refresh, audience and scope hardening) is deleted.

No trust anchor moves. A key blob is verified against the pinned peer-org key whatever carried it,
and generation monotonicity is still enforced in the tunnel (`src/lib/control.ts`). A relay token
is only ever presented to the relay, which verifies it; the tunnel refuses one whose claims name
another session, role or tunnel identity. Because it cannot check the signature, it also refuses one
that expires later than the issuer's lifetime allows (`FUSION_RELAY_TOKEN_MAX_LIFETIME_MS`, 15 min):
without that bound, a forged token with a distant expiry would be held and every genuine
replacement refused as older.

## What it costs, and how the code answers §17.4

- **(a) The Setup App is a runtime dependency.** If it stops, no peer key, token or status moves.
  A tunnel that ends holds its exit (up to `FUSION_STATUS_HANDOVER_MS`, 30 s) for a Setup App that has been reading status to
  collect the terminal report, and on a stop signal up to 10 s with a `shutdown` report (the platform
  may be replacing the task, and the counters since the last report must not be lost).
- **(b) Recovery is poll-bounded.** The attention flag (`awaitingPeerGeneration`: 1 before the
  first key, last + 1 after a peer restart) lets a tight enclave-local poll turn that into
  seconds. A flagged report (`reason` other than `interval`) is offered on every read under one `reportSeq`
  until the Setup App acknowledges it (`POST /local/status/ack`), so a lost response or a second
  reader cannot consume it; `terminal` and `shutdown` stay.
- **(c) Token lifetime is coupled to the poll.** Relay-token lifetime must be at least
  3 × the Setup App poll interval plus the relay's grace window. `relayTokenExpiresAt` on local
  status lets a restarted Setup App know when to refresh without having kept state.

`testing/fake-setup-app.ts` implements the broker loop and is the reference for the real Setup
App's (FU-057).

## Removed

`src/lib/bma/client.ts`, `src/lib/bma/credential.ts`, the bundle's `bma.endpoint` /
`bma.credential`, `POST /tunnel/credential`, `DelegatedCredentialClaimsSchema`, and the tunnel tuning knobs
`FUSION_TOKEN_REFRESH_LEAD_MS`, `FUSION_STATUS_INTERVAL_MS` and `FUSION_PEERKEY_POLL_MS`, whose
cadences now belong to the Setup App.
