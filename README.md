# fusion-tunnel-app

The SafeInsights **Fusion Tunnel App**: a per-study-job, per-leg enclave container for the Enclave Fusion Framework. It owns all inter-enclave communication and end-to-end encryption (Noise_IK). Researcher code talks only to its enclave-local API through the fusion SDK; the tunnel talks only to the Fusion Relay and the Management App (BMA). It is launched, provisioned and torn down by the Setup App and holds no long-lived secrets: every keypair is minted in memory at launch and dies with the container.

**Status (2026-10-27): 0.0.1 on `main`.** Local API v2 (`apiVersion 2.0.0`) and relay wire protocol v2, against the memory-only pass-through relay (`fusion-relay` `main`, deployed in Sandbox and Dev). CI publishes the image to Harbor and it runs as a service in the Mars U Fusion enclaves (Sandbox, Dev) against the deployed sandbox relay; the in-process harness runs two-party and hub studies against in-repo fakes of the relay and the BMA. Exercised only against the in-repo fake BMA: the Management App has no `/tunnel/*` routes yet.

- Authoritative spec: `SafeInsights Enclave Fusion Architecture Doc-v2.md` (§4.1, §5–§8, §13) in the parent workspace; design changes are recorded in `fusion-decisions.md`
- Local API contract for SDK authors: `fusion-sdk/spec/local-api.md`
- Decisions: [`docs/decisions/`](docs/decisions/) — 0001 Noise library and explicit transport counters, 0002 one tunnel per leg

## What it does

One instance serves exactly one source→destination **leg**. At the hub (a SafeInsights-hosted destination enclave) a job runs one instance per Data Partner source as sidecars; the tunnel is not topology-aware beyond carrying `legId`.

1. **Identity.** Fresh X25519 static + Ed25519 proof-of-possession keypairs and a `connectionId` at every launch; private halves never serialize.
2. **Provisioning** (`GET /local/identity`, `POST /local/configure`, bearer `FUSION_PROVISION_TOKEN`). The bundle carries no Management App endpoint or credential: the tunnel never calls the Management App (v2 §17, adopted 2026-11-03). The Setup App publishes the org-signed key blob and delivers the bundle: relay endpoint/session/token, role, `studyId`/`jobId`/`legId`, session nonce, the pinned peer-org key **for this leg**, the local bearer token, the manifest caps and (on re-provision) `capsConsumed`.
3. **Peer key.** Fetched from the BMA directory by the Setup App and delivered on `POST /local/peer-key`; `GET /local/status` carries `awaitingPeerGeneration` while the tunnel needs one. Verified here against the **pinned** org key — never against anything in the directory response — with generation monotonicity (strictly newer after a peer restart). The generation is not signed, so it only orders keys: a pin-verified blob whose fingerprint the relay shows attached is taken whatever its number, and a key the peer has moved on from is refused under any number (409 `superseded`) unless the relay shows it.
4. **Relay + channel.** Outbound WSS, token + PoP challenge, `Noise_IK_25519_ChaChaPoly_BLAKE2b` (destination initiates and pre-shares the source's static; the source compares the destination's static against the pin-verified directory key before message 2). Prologue binds study, session, org slugs, roles, generations and the BMA nonce. The relay tells each side whether the peer is attached and the peer's key fingerprint; a changed fingerprint means the peer restarted: the tunnel raises `awaitingPeerGeneration` (last + 1) on its local status, the Setup App delivers the new blob, and the tunnel re-handshakes.
5. **Egress.** Exactly one endpoint outside the enclave: the relay. The Setup App is the enclave's only Management App client, at launch and for the whole study.
6. **Local API** (bearer-authenticated): `GET /v1/info`, `POST /v1/request`, `DELETE /v1/request/:correlationId`, `GET /v1/responses/:correlationId`, `GET /v1/messages/next`, `POST /v1/messages`, `POST /v1/complete`. A `200` on a long-poll **is** the acknowledgement; there is no ack route. Direction is structural: a source has no route through which to originate.
7. **Reliability, owned entirely by the two tunnels.** 32 KiB chunks with AEAD-bound headers, bucketed padding, a bounded plaintext outbox re-encrypted across epochs and retransmitted on a timer (`ERRORED` after `FUSION_MAX_SENDS` or `FUSION_UNACKED_MAX_MS`), end-to-end ACKs, dedup by AEAD-protected `messageId`, NACK-discard, explicit transport counters with a replay window, source-enforced caps on response **and** query plaintext bytes, budget hints, authenticated CLOSE carrying the terminal code. The relay token is replaced by the Setup App on `POST /local/relay-token`, and the content-free status report is read by it on `GET /local/status` and forwarded. A flagged report (`transition`, `near_limit`) is offered on every read under one `reportSeq` until the Setup App acknowledges it on `POST /local/status/ack`; `terminal` and `shutdown` (the last report of a tunnel told to stop) stay, and acknowledging one releases the tunnel's exit. The relay stores nothing: a relay restart is just a reconnect.

## Contracts this repo owns (mirrored elsewhere)

| File                          | Contract                                                                          | Consumer        |
| ----------------------------- | --------------------------------------------------------------------------------- | --------------- |
| `src/schemas/provisioning.ts` | `/local/identity`, `/local/configure` bundle                                      | setup-app       |
| `src/schemas/broker.ts`       | `/local/peer-key`, `/local/relay-token`, `/local/status` (+ `/ack`): brokered     | setup-app       |
| `src/local-api.ts`            | the `/v1/*` API (schemas + routes in one file)                                    | fusion-sdk      |
| `src/schemas/bma.ts`          | key blob + signature payload, peer-key, relay-session, status report (org-JWT)    | management-app  |
| `src/schemas/channel.ts`      | prologue, chunk header, transport frame, channel message (frozen v1 byte layouts) | the peer tunnel |
| `src/relay-protocol.ts`       | **verbatim copy** of `fusion-relay/src/protocol.ts`; `pnpm run check:protocol`    | fusion-relay    |

The fakes in `testing/` are built on these schemas and are the executable form of each contract.

## Running

```sh
pnpm install
pnpm run checks        # typecheck + lint + protocol mirror check
pnpm run test          # unit + in-process integration (two-party, close, hub studies), with coverage
pnpm run build         # esbuild → dist/server.js (CJS; sodium-native external)
pnpm run dev           # tsx watch
```

Compose stacks (fake relay, fake BMA, one fake Setup App that provisions and then brokers, tunnels, scripted RCs). The tunnels share a network with the relay only, never with the fake BMA:

```sh
pnpm run compose:two-party   # one leg dp-a → si-hub; exits with the destination RC's code
pnpm run compose:hub         # two legs (dp-a, dp-b) into one destination enclave
```

Every tunnel container runs `read_only` with no volumes; CI also starts the runtime image with `docker run --read-only` and checks `/health`.

One enclave at a time, for tunnels that run somewhere else (the in-enclave tests in `fusion-testing`): `testing/bin/setup-org.ts` (`pnpm run harness:setup-org`) is the per-org half of `setup.ts`. It provisions one tunnel for one org, leg and role against a fake BMA and then **stays up as that tunnel's broker until the leg ends** (exit 0 on `CLOSED`, 2 on `LIMIT_EXCEEDED`, 1 otherwise; wait on its `setup.channel_up` line, not its exit; cadence via `BROKER_POLL_MS`, `BROKER_STATUS_INTERVAL_MS`, `BROKER_TOKEN_REFRESH_LEAD_MS`), holding only its own org's private key (`ORG_PRIVATE_KEY_PEM`) and taking the peer org's public key as the pinned value (`PEER_ORG_PUBLIC_KEY_PEM`); `TUNNEL_URL` or `TUNNEL_URLS` + `TUNNEL_LABEL`, `FUSION_PROVISION_TOKEN`, `BMA_URL`, `ORG_SLUG`, `PEER_ORG_SLUG`, `STUDY_ID`, `JOB_ID`, `LEG_ID`, `ROLE`, `LOCAL_API_TOKEN`, optional `CAPS_JSON`, `GUARDS_JSON`, `OPERATIONS_JSON`, `REGISTER_ORG`, `CHECK_LOCKED`, `WAIT_FOR_CHANNEL_UP_MS`. Exit 3 means the tunnel already holds another study. The fake BMA (`testing/bin/fake-bma.ts`) takes its relay-token signing key as `BMA_RELAY_PRIVATE_KEY_PEM` (the PEM itself, for a secret injected into the environment) or `BMA_RELAY_PRIVATE_KEY_FILE`; a value that is not a key is an error, never a generated fallback.

### Environment

| Variable                                          | Meaning                                                                                                               | Default     |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------- |
| `PORT`                                            | enclave-local listen port                                                                                             | 3003        |
| `FUSION_PROVISION_TOKEN`                          | **required** bootstrap bearer for `/local/*`; the Setup App injects it into the tunnel container only, never the RC's | —           |
| `FUSION_LONGPOLL_MS`                              | long-poll hold                                                                                                        | 25000       |
| `FUSION_HEARTBEAT_MS` / `FUSION_HEARTBEAT_MISSES` | relay heartbeat watchdog (ADMITTED cadence overrides)                                                                 | 30000 / 2   |
| `FUSION_RECONNECT_MIN_MS` / `_MAX_MS`             | relay re-dial backoff                                                                                                 | 500 / 30000 |
| `FUSION_CLOSE_TIMEOUT_MS`                         | bound on the CLOSE sequence                                                                                           | 30000       |
| `FUSION_HANDSHAKE_RETRY_MS` / `_MAX_ATTEMPTS`     | message-1 retry cadence / bound                                                                                       | 2000 / 300  |
| `FUSION_RETRANSMIT_MS`                            | re-send an un-ACKed message after this long                                                                           | 5000        |
| `FUSION_MAX_SENDS`                                | sends of one message before the leg is `ERRORED`                                                                      | 10          |
| `FUSION_UNACKED_MAX_MS`                           | age of the oldest un-ACKed message before the leg is `ERRORED`                                                        | 24 h        |
| `FUSION_BACKPRESSURE_RETRY_MS`                    | re-offer after relay BACKPRESSURE / RATE_LIMITED                                                                      | 500         |
| `FUSION_INFLIGHT_MAX_MSGS`                        | un-ACKed messages the outbox holds before `POST` answers 429                                                          | 64          |
| `FUSION_OUTBOX_MAX_BYTES`                         | plaintext bytes the outbox holds before `POST` answers 429                                                            | 256 MiB     |
| `FUSION_MAX_MESSAGE_BYTES`                        | largest message payload accepted on the local API (413 above)                                                         | 64 MiB      |
| `FUSION_INBOX_MAX_BYTES`                          | bound on partially reassembled inbound bytes                                                                          | 64 MiB      |
| `FUSION_EXIT_GRACE_MS`                            | keep the local API up after a terminal state                                                                          | 5000        |
| `FUSION_STATUS_HANDOVER_MS`                       | wait for the Setup App to acknowledge the final status before exiting                                                 | 30000       |
| `FUSION_RELAY_TOKEN_MAX_LIFETIME_MS`              | longest relay-token life the issuer grants; a delivered token expiring later (plus 60 s skew) is refused              | 15 min      |
| `FUSION_RELAY_REFUSED_MAX_MS`                     | how long the relay may keep refusing the tunnel's tokens before the leg is `ERRORED`                                  | 15 min      |

All tuning values are **provisional** (v2 §15.6) pending load testing against the real relay. Padding buckets are a frozen wire constant (`PAD_BUCKETS` in `src/schemas/channel.ts`), not tuning.

### RC-facing env contract (what the Setup App injects)

`FUSION_ROLE` (`source|destination`); one leg: `FUSION_TUNNEL_ENDPOINT` + `FUSION_TUNNEL_TOKEN`; N legs at the hub: `FUSION_TUNNEL_ENDPOINTS` + `FUSION_TUNNEL_TOKENS` JSON maps keyed by leg label. `GET /v1/info` returns `{apiVersion, studyId, jobId, legId, orgSlug, peerOrgSlug, role, direction, state, caps, guards?, operations?}` so a peer-addressed SDK maps each endpoint to a peer.

## CI/CD

One workflow, `.github/workflows/checks.yml`, runs on every PR and on every push to `main`. It is written to be copied into other SafeInsights app repos; the security rules it follows are management-app's (OTTER-545) and are spelled out in the header comment of the file. The short version: every checkout has `persist-credentials: false`, every job has the minimum `permissions:`, every third-party action is pinned to a commit SHA, scanners run in jobs of their own so PR code never executes next to them, and nothing a PR can reach holds a secret.

### What runs

| Job                     | On        | What it does                                                                                                                                                                                                                                                                     |
| ----------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks`                | PR + main | `pnpm install --frozen-lockfile`, then `pnpm run lint`, `typecheck`, `test`, `build`; builds the Dockerfile's `runtime` target and smoke-tests it with `--read-only`.                                                                                                            |
| `compose-smoke`         | PR + main | Runs the two-party and hub `docker compose` stacks end to end. App-specific; drop or replace it in another repo.                                                                                                                                                                 |
| `trivy`                 | PR + main | Vulnerabilities and secrets (`trivy.yaml`), then licenses, HIGH/CRITICAL fail. Suppressions live in `.trivyignore.yaml`, each path-scoped, with an expiry date and a statement.                                                                                                  |
| `semgrep`               | PR + main | Semgrep CE SAST with `p/ci`, `p/typescript`, `p/nodejs`, `p/dockerfile`, `p/github-actions`; any finding fails. Installed from the hash-locked `.github/semgrep/uv.lock`. Exclusions in `.semgrepignore`; false positives get an inline `// nosemgrep: <rule-id>` with a reason. |
| `version-bump-advisory` | PR only   | Warns (never fails) when runtime-relevant paths or dependencies changed without a `package.json` version bump, because such a merge publishes nothing.                                                                                                                           |
| `publish`               | main only | `needs:` all of the above. Publishes the image and cuts the GitHub release; see Releasing. The only job with `contents: write` and the only one that can read the Harbor credentials.                                                                                            |

Dependabot (`.github/dependabot.yml`) bumps the SHA-pinned actions weekly with a 7-day cooldown. It does not manage application dependencies (manual cadence plus pnpm's `minimumReleaseAge`) or the Semgrep lock (`uv lock --project .github/semgrep` by hand after editing the pin in its `pyproject.toml`).

### Releasing

Images are published by CI, never by hand. The image tag is `version` in `package.json`, so a release is a PR that bumps it (semver: patch for fixes, minor for new behaviour, major for a Local API or relay wire break).

- **On merge to main**, once every check is green, the `publish` job builds the `runtime` target and pushes `harbor.safeinsights.org/safeinsights-public/fusion-tunnel-app:<version>`, then creates the `v<version>` git tag and a GitHub Release with generated notes. The first publish creates the Harbor repository. CI pushes only the version tag and never `:latest`, so always pull a pinned version.
- **Merges that do not bump the version publish nothing** (Dependabot, CI-only or docs-only changes): the job sees the tag already in Harbor and skips the image steps without logging in. A reused version number (tag `v<version>` already pointing at another commit) fails the job rather than overwriting anything.
- **Concurrent merges** queue behind one another (`concurrency: publish-main`, `queue: max`), so no version is dropped.
- **Credentials** are a Harbor robot account scoped to push on `safeinsights-public/fusion-tunnel-app`, stored as `HARBOR_USERNAME` / `HARBOR_PASSWORD` in the `harbor` GitHub environment (deployment branches: protected branches only, which is `main`). Nothing in the repo or in a PR-reachable job can read them.
- **When a publish fails**, the run's step summary says which parts landed (image, release); re-running the job finishes whatever is missing without repeating what already landed.

### Reusing this in another app

Files to copy as they are: `.github/workflows/checks.yml`, `.github/dependabot.yml`, `.github/semgrep/` (both files), `.semgrepignore`, `trivy.yaml`, `.trivyignore.yaml` (empty its `vulnerabilities:` list; the entries here are this repo's).

Then edit, in `checks.yml`:

1. **`IMAGE`** in the `publish` job's `env:`, and the repository name in the Harbor API URL inside _Check whether Harbor already has this version_ (`.../repositories/<name>/artifacts/`). The project stays `safeinsights-public`; it must be a public Harbor project because the existence probe is anonymous.
2. **The `checks` job's app steps**: the `docker build -t <name>:ci` tag, and the read-only smoke test (port, health path, required env). If the app needs a writable filesystem, say so there and drop `--read-only`; do not silently remove the test.
3. **`compose-smoke`**: delete it, or point it at the repo's own compose stacks, and remove it from the `publish` job's `needs:`.
4. **Semgrep packs**: swap `p/typescript` / `p/nodejs` for the app's language packs; keep `p/ci`, `p/dockerfile`, `p/github-actions`.
5. **The advisory's path regex** (`relevant=` in `version-bump-advisory`) if the runtime source lives somewhere other than `src/` or the build config differs.
6. **`--target runtime`** in both `docker build` calls if the Dockerfile names its final stage differently.

The repo itself needs: `package.json` scripts `lint`, `typecheck`, `test`, `build`; a `version` of the form `MAJOR.MINOR.PATCH` (anything else fails `publish` on purpose); `packageManager: pnpm@…`; a Node major matching `node-version:` in the workflow (22, the runtime image's).

GitHub settings (repo admin):

- **`main` protected**: require a PR, require the `Lint, typecheck, test, build`, `Trivy`, `Semgrep SAST` and `compose-smoke` checks. `publish` is skipped on PRs, which branch protection counts as passing.
- **Environment `harbor`** with _Deployment branches: protected branches only_ and the two secrets `HARBOR_USERNAME` / `HARBOR_PASSWORD`. Create the environment **before** the first merge; a job that references a missing environment auto-creates it with no branch policy. If an org-level secret of the same name is shared with the repo, unshare it: org secrets are readable by every job regardless of environment, and the environment protection is then moot.
- **Harbor**: a robot account per repo (Projects → safeinsights-public → Robot Accounts; push + pull on repository, with an expiry), not a shared one, so a leak from one repo cannot reach the others' images.

Things that bit here, so you do not rediscover them: Trivy finds new advisories between a PR going green and its merge, so a red Trivy on main with no code change is normal, and the fix is a lockfile bump (`pnpm update <pkg>@<fixed> --depth Infinity --lockfile-only`, then `pnpm dedupe --lockfile-only` if two versions remain) or a time-boxed entry in `.trivyignore.yaml` when no fixed release exists. `gh api` prints a 404's body to stdout, so test its exit status, never its output, when probing for refs.

## Lifecycle, terminal states and exit codes

`AWAITING_CONFIG → CONFIGURED → PEER_KEY_VERIFIED → RELAY_ATTACHED → CHANNEL_UP → CLOSING → CLOSED`, with `ERRORED` and `LIMIT_EXCEEDED` as failure terminals and `CHANNEL_UP → RELAY_ATTACHED` as the re-handshake path after the peer restarts.

Once a leg has ended, every `/v1` route except `/v1/info` answers `200 {terminal: true, code, message?, detail?}` (`STUDY_COMPLETE | SESSION_ERRORED | LIMIT_EXCEEDED`; `detail = {cap, limit, observed}` on a cap breach). Before the channel is up they answer `503 {code: "NOT_READY"}` with `Retry-After`. Errors are flat bodies `{code, message, ...}`. The process exits **0 on CLOSED, 1 on ERRORED, 2 on LIMIT_EXCEEDED** after the terminal status report and a grace period (`FUSION_EXIT_GRACE_MS`); `SIGTERM` reports a shutdown and exits 0. In a hub task the Setup App stops the whole task once every leg's tunnel has exited; a non-zero exit on any leg fails the run and nothing restarts (a restart from round 1 would re-consume the sources' caps).

The terminal code always comes from the peer's **authenticated** CLOSE (or this tunnel's own decision): a relay that ends a session without one produces `SESSION_ERRORED`, never `STUDY_COMPLETE`.

## Layout

```
src/
  server.ts tunnel.ts config.ts    entrypoint, per-instance composition (incl. /local routes), tuning table
  http.ts                          router, node:http adapter, JSON helpers, flat error bodies
  local-api.ts                     the /v1 contract: schemas, guard, routes
  relay-protocol.ts                verbatim copy of the relay's wire contract
  schemas/                         provisioning bundle, brokered local routes, BMA, channel byte layouts (zod)
  lib/identity lifecycle long-poll exchange channel relay-client exit logger
  lib/control verify-peer-key      what the Setup App supplies and collects: peer key (pin-verified), relay token, status
  lib/noise/                       NoiseSession over noise-handshake, transport cipher, prologue, chunk header
  reliability/                     padding, chunker, outbox, inbox, caps, delivery (retransmit + ACK)
testing/                           fake relay, fake BMA, fake Setup App, RC drivers, harnesses, compose entrypoints
tests/integration/                 reliability, close and study (two-party + hub) scenarios
docs/decisions/                    ADRs
```

## Known gaps and hand-offs

- **Not run against a real BMA.** The BMA endpoints in `schemas/bma.ts` are this repo's proposal and need the BMA team's review (notably `legId`-scoped directory rows, org-JWT on every route with a party-of-the-leg check, and the strict status-report shape). The fake's party check is "has published into the leg"; a real BMA reads the study record.
- **`/local/*` requires the bootstrap bearer** `FUSION_PROVISION_TOKEN` (security review C18 / threat model EB-08): the RC shares the tunnel's network namespace and must not be able to win the provisioning race. The Setup App has to mint a per-tunnel token, put it in the tunnel container's environment (not the RC's) and present it on both `/local` calls — Setup App work outside this repo.
- **The Setup App is a runtime dependency of a running study** (v2 §17.3): if it stops, no peer key, relay token or status moves. The broker loop in `testing/fake-setup-app.ts` is the reference for the real one (FU-057): poll `GET /local/status`, deliver the peer key when `awaitingPeerGeneration` is set (and whenever the channel is not up), replace the relay token ahead of `relayTokenExpiresAt` and at once when `relayTokenRefused` is present, forward any report whose `reason` is not `interval` at once and acknowledge its `reportSeq` (only after the forward succeeded, and for the final report too; if the answer is `acknowledged: false`, a newer report has replaced it or more cap has been spent since, so keep polling and forward that one before ending), keep retrying an unsent report even after the tunnel is gone, and put a timeout on every request. Relay-token lifetime must be at least 3 × the poll interval plus the relay's grace window. A tunnel that ends holds its exit up to `FUSION_STATUS_HANDOVER_MS` (30 s) for a Setup App that has been reading status to acknowledge the terminal report (a read alone does not release it), so the poll interval plus the slowest Management App call must stay under that; on SIGTERM it waits up to 10 s with a `shutdown` report. With the channel up or closing, the tunnel takes a new peer key only after the relay signalled a peer restart (409 `not_awaiting` otherwise), and it refuses a relay token that is expired, expires before the one it holds, expires later than `FUSION_RELAY_TOKEN_MAX_LIFETIME_MS` from now (409 `too_far`; the tunnel cannot verify the signature, so this keeps a forged token from shutting out genuine ones), or is bound to another tunnel identity. That value must be at least the Management App's relay-token lifetime: `POST /local/configure` answers 400 when the bundle's first token already exceeds it, so a mismatch fails provisioning instead of the first refresh, and the broker backs off (doubling to 60 s) when a replacement is refused. Decide whether to offer a peer key by comparing whole blobs, not generations: never re-offer one that failed verification (422), retry a 409 with back-off, and offer the directory's blob again if `report.peerGeneration` shows the tunnel holds another; a "nothing at or below the highest generation offered" rule lets one bad directory answer block every later key. When the relay refuses the held token the tunnel sets `relayTokenRefused`, takes a replacement that expires sooner (never a refused one again: 409 `refused`), and ends `ERRORED` if the relay is still refusing the token it holds after `FUSION_RELAY_REFUSED_MAX_MS`. `near_limit` is raised, one flag at a time, whenever a cap is nearly spent and there is spend no acknowledged report has covered. A stop signal during the exit wait ends the wait and keeps the terminal exit code.
- **Setup App work outside this repo**: N sidecars per hub task, per-leg provisioning, explicit `StopTask`, `capsConsumed` re-seeding from the BMA's last report.
- A source's re-issued unanswered query is re-queued for a restarted RC (v2 §8 row 3); a live RC must dedup by `correlationId`, which the SDK does.
- Runtime image is `node:22-bookworm-slim`, not Alpine: the `sodium-native` prebuild links glibc (ADR 0001).
