import jwt from 'jsonwebtoken'
import { TERMINAL_STATES, type TunnelState } from '@/lib/lifecycle'
import {
    CapsConsumedSchema,
    IdentityResponseSchema,
    type Caps,
    type CapsConsumed,
    type ConfigurationBundle,
    type Guards,
    type Operation,
    type Role,
} from '@/schemas/provisioning'
import {
    PeerKeyResponseSchema,
    PublishKeyResponseSchema,
    RelaySessionResponseSchema,
    signKeyBlob,
    type StatusReport,
} from '@/schemas/bma'
import { LocalStatusResponseSchema, StatusAckResponseSchema, type LocalStatusResponse } from '@/schemas/broker'
import { ORG_JWT_AUDIENCE } from '@/testing/fake-bma'
import { PROVISION_TOKEN, type OrgKeypair } from '@/testing/fixtures'

// The harness's Setup App: holder of the org private key and the enclave's only Management App
// client (v2 §4.4, §17). At launch it performs every org-authenticated provisioning step on a
// tunnel's behalf: read the fresh public keys, sign and publish the key blob, obtain the relay
// session, and deliver the configuration bundle with the pinned peer-org key from the "approved
// study configuration". For the rest of the study it brokers: it fetches the peer's key blob and
// hands it to the tunnel, replaces the relay token ahead of expiry, and forwards the tunnel's
// content-free status. The tunnel itself reaches nothing but the relay.

export type ProvisionRequest = {
    studyId: string
    jobId: string
    legId: string
    role: Role
    peerOrgSlug: string
    /** Pinned from the approved study configuration — never fetched from the BMA. */
    peerOrgPublicKeyPem: string
    localApiToken: string
    /** The tunnel's FUSION_PROVISION_TOKEN (the Setup App injected it into the tunnel's environment). */
    provisionToken?: string
    caps?: Caps
    guards?: Guards
    operations?: Operation[]
    /** 'bma' re-seeds from the BMA's last status report (re-provision); an object seeds explicitly. */
    capsConsumed?: CapsConsumed | 'bma'
}

export type ProvisionResult = {
    bundle: ConfigurationBundle
    generation: number
    configureStatus: number
    relayTokenExpiresAt: string
}

export type BrokerOptions = {
    /** Enclave-local poll of GET /local/status; also the cadence of every retry. */
    pollMs?: number
    /** Forward an unflagged (`interval`) status report this often. Flagged ones go at once. */
    statusIntervalMs?: number
    /** Fetch a replacement relay token this long before the current one expires. */
    tokenRefreshLeadMs?: number
    /** Give up once the tunnel has been unreachable for this many consecutive polls. */
    maxUnreachablePolls?: number
    /** Longest wait between deliveries (relay token or peer key) the tunnel keeps refusing, doubling from pollMs. */
    refusalRetryMaxMs?: number
    /**
     * Bound on every request the broker makes. The steps of a poll run one after another, so a call
     * left to hang would hold up token refresh and status with it.
     */
    requestTimeoutMs?: number
    /** One call per broker action or failure; content-free. */
    onEvent?: (event: string, fields: Record<string, unknown>) => void
}

export type BrokerEnd = { reason: 'terminal' | 'shutdown' | 'stopped' | 'tunnel_gone'; state?: TunnelState }

export type Broker = {
    stop(): void
    /**
     * Resolves when the terminal report has been forwarded and acknowledged, the tunnel was stopped
     * (`shutdown`: likewise) or is gone or replaced, or stop() was called.
     */
    done: Promise<BrokerEnd>
}

export const BROKER_DEFAULTS = Object.freeze({
    pollMs: 1_000,
    statusIntervalMs: 60_000,
    tokenRefreshLeadMs: 120_000,
    maxUnreachablePolls: 10,
    requestTimeoutMs: 5_000,
    /** Longest wait between deliveries the tunnel keeps refusing. */
    refusalRetryMaxMs: 60_000,
})

export class FakeSetupApp {
    constructor(
        readonly orgSlug: string,
        private readonly orgKey: OrgKeypair,
        private readonly bmaUrl: string,
        private readonly fetchImpl: typeof fetch = fetch,
    ) {}

    orgJwt(): string {
        return jwt.sign({ iss: this.orgSlug, aud: ORG_JWT_AUDIENCE }, this.orgKey.privateKey, {
            algorithm: 'RS256',
            expiresIn: 60,
        })
    }

    async provision(tunnelUrl: string, request: ProvisionRequest): Promise<ProvisionResult> {
        const provisionAuth = { authorization: `Bearer ${request.provisionToken ?? PROVISION_TOKEN}` }
        // 1. the tunnel's freshly generated public keys
        const identityRes = await this.fetchImpl(`${tunnelUrl}/local/identity`, { headers: provisionAuth })
        if (identityRes.status !== 200) throw new Error(`identity: ${identityRes.status}`)
        const identity = IdentityResponseSchema.parse(await identityRes.json())
        const publicKey = Buffer.from(identity.publicKey, 'base64url')
        const popKey = Buffer.from(identity.popKey, 'base64url')

        // 2. sign with the org key (domain-separated) and publish; the directory assigns the generation
        const keySignature = signKeyBlob(this.orgKey.privateKey, {
            studyId: request.studyId,
            jobId: request.jobId,
            legId: request.legId,
            connectionId: identity.connectionId,
            publicKey,
            popKey,
        }).toString('base64url')
        const published = await this.bma('PUT', '/tunnel/keys', {
            studyId: request.studyId,
            jobId: request.jobId,
            legId: request.legId,
            ...identity,
            keySignature,
        })
        if (published.status !== 201) throw new Error(`publish key: ${published.status} ${await published.text()}`)
        const { generation } = PublishKeyResponseSchema.parse(await published.json())

        // 3. relay session, token and nonce
        const session = await this.relaySession(request)

        // 4. cumulative counters from the BMA's last status report on a re-provision
        let capsConsumed = request.capsConsumed === 'bma' ? undefined : request.capsConsumed
        if (request.capsConsumed === 'bma') {
            const consumedRes = await this.bma(
                'GET',
                `/tunnel/consumed?studyId=${request.studyId}&legId=${request.legId}`,
            )
            if (consumedRes.status === 200) capsConsumed = CapsConsumedSchema.parse(await consumedRes.json())
        }

        // 5. the bundle, with the pinned peer-org key from the approved study configuration
        const bundle: ConfigurationBundle = {
            studyId: request.studyId,
            jobId: request.jobId,
            legId: request.legId,
            role: request.role,
            direction: session.direction,
            orgSlug: this.orgSlug,
            peerOrgSlug: request.peerOrgSlug,
            keyGeneration: generation,
            relay: { endpoint: session.relayEndpoint, sessionId: session.relaySessionId, token: session.relayToken },
            sessionNonce: session.sessionNonce,
            peerOrgPublicKey: request.peerOrgPublicKeyPem,
            localApiToken: request.localApiToken,
            caps: request.caps ?? {},
            ...(capsConsumed ? { capsConsumed } : {}),
            ...(request.guards ? { guards: request.guards } : {}),
            ...(request.operations ? { operations: request.operations } : {}),
        }
        const configured = await this.fetchImpl(`${tunnelUrl}/local/configure`, {
            method: 'POST',
            headers: { ...provisionAuth, 'content-type': 'application/json' },
            body: JSON.stringify(bundle),
        })
        return {
            bundle,
            generation,
            configureStatus: configured.status,
            relayTokenExpiresAt: session.relayTokenExpiresAt,
        }
    }

    /**
     * The runtime half: poll the tunnel's local status and do whatever it needs from the Management
     * App. Runs until the terminal report is forwarded, the tunnel disappears, or stop().
     */
    broker(
        tunnelUrl: string,
        request: Pick<ProvisionRequest, 'studyId' | 'jobId' | 'legId' | 'role' | 'peerOrgSlug' | 'provisionToken'>,
        options: BrokerOptions = {},
    ): Broker {
        const tuning = { ...BROKER_DEFAULTS, ...options }
        const emit = options.onEvent ?? (() => undefined)
        const provisionAuth = { authorization: `Bearer ${request.provisionToken ?? PROVISION_TOKEN}` }
        const local = (method: string, path: string, body?: unknown) =>
            this.fetchImpl(`${tunnelUrl}${path}`, {
                method,
                headers: { ...provisionAuth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(tuning.requestTimeoutMs),
            })

        let stopped = false
        let timer: NodeJS.Timeout | undefined
        let finish!: (end: BrokerEnd) => void
        const done = new Promise<BrokerEnd>((resolve) => {
            finish = resolve
        })
        const end = (result: BrokerEnd) => {
            stopped = true
            if (timer) clearTimeout(timer)
            emit('broker.ended', result)
            finish(result)
        }

        /**
         * The blob last handed to the tunnel and how that went. Compared whole, never by generation:
         * the number is unsigned, so "nothing at or below the highest one offered" would let one bad
         * directory answer block every genuine key after it.
         */
        let offered: { blob: string; status: number; tries: number; retryAt: number } | undefined
        let unreachable = 0
        let lastForwardAt = 0
        /** Whether this tunnel has ever answered as configured; one that stops doing so was replaced. */
        let sawConfigured = false
        let replaced = false
        /** Polls spent retrying a last report after the tunnel went away. */
        let orphanedPolls = 0
        /** A flagged report not yet forwarded. Kept across polls, and after the tunnel is gone. */
        let unsent: { report: StatusReport; seq?: number } | undefined
        /** The flag last forwarded: the tunnel offers it again until the acknowledgement lands. */
        let forwardedSeq: number | undefined
        let unacked: number | undefined
        /** The final report is forwarded; what is left is to acknowledge it, which releases the tunnel's exit. */
        let ending: BrokerEnd | undefined
        /** A refused relay token is not retried every poll: each try mints a session at the Management App. */
        let tokenRefusals = 0
        let tokenRetryAt = 0

        const backoff = (tries: number) => Math.min(tuning.pollMs * 2 ** tries, tuning.refusalRetryMaxMs)

        const brokerPeerKey = async (status: LocalStatusResponse): Promise<void> => {
            // Until the channel is up the peer may re-provision without any presence change reaching the
            // tunnel, so keep watching the directory; afterwards only when the tunnel raises the flag.
            const settled = status.state === 'CHANNEL_UP' || status.state === 'CLOSING'
            if (status.awaitingPeerGeneration === undefined && settled) return
            const params = new URLSearchParams({ studyId: request.studyId, legId: request.legId })
            const res = await this.bma('GET', `/tunnel/peer-key?${params}`, undefined, tuning.requestTimeoutMs)
            if (res.status === 204) return
            if (res.status !== 200) throw new Error(`peer-key returned ${res.status}`)
            const blob = PeerKeyResponseSchema.parse(await res.json())
            const key = JSON.stringify(blob)
            if (offered?.blob === key) {
                // Failed verification: the same bytes will fail again. Only a different blob is worth offering.
                if (offered.status === 422 || offered.status === 400) return
                if (offered.status === 200 && status.report?.peerGeneration === blob.generation) return
                // Refused for a reason that can pass (the relay has not shown this key yet), or since
                // displaced in the tunnel by some other key.
                if (Date.now() < offered.retryAt) return
            }
            const delivered = await local('POST', '/local/peer-key', blob)
            const refusal =
                delivered.status === 409
                    ? ((await delivered.json().catch(() => ({}))) as { reason?: string }).reason
                    : undefined
            const tries = offered?.blob === key ? offered.tries + 1 : 1
            offered = { blob: key, status: delivered.status, tries, retryAt: Date.now() + backoff(tries) }
            emit(delivered.status === 200 ? 'broker.peer_key_delivered' : 'broker.peer_key_refused', {
                legId: request.legId,
                generation: blob.generation,
                status: delivered.status,
                ...(refusal ? { reason: refusal } : {}),
            })
        }

        const brokerRelayToken = async (status: LocalStatusResponse): Promise<void> => {
            // The relay refused the token the tunnel holds: replace it now, whatever its expiry claims.
            if (!status.relayTokenRefused) {
                if (!status.relayTokenExpiresAt) return
                if (Date.parse(status.relayTokenExpiresAt) - tuning.tokenRefreshLeadMs > Date.now()) return
            }
            if (Date.now() < tokenRetryAt) return
            const session = await this.relaySession(request, tuning.requestTimeoutMs)
            const delivered = await local('POST', '/local/relay-token', { relayToken: session.relayToken })
            if (delivered.status !== 200) {
                const body = (await delivered.json().catch(() => ({}))) as { reason?: string }
                tokenRetryAt = Date.now() + backoff(++tokenRefusals)
                emit('broker.relay_token_refused', {
                    legId: request.legId,
                    status: delivered.status,
                    ...(body.reason ? { reason: body.reason } : {}),
                })
                return
            }
            tokenRefusals = 0
            emit('broker.relay_token_delivered', { legId: request.legId, expiresAt: session.relayTokenExpiresAt })
        }

        const forward = async (report: StatusReport): Promise<void> => {
            const res = await this.bma('POST', '/tunnel/status', report, tuning.requestTimeoutMs)
            if (res.status >= 300) throw new Error(`status returned ${res.status}`)
            lastForwardAt = Date.now()
            emit('broker.status_forwarded', { legId: request.legId, state: report.state, reason: report.reason })
        }

        const acknowledge = async (): Promise<void> => {
            if (unacked === undefined) return
            const res = await local('POST', '/local/status/ack', { reportSeq: unacked })
            if (res.status !== 200) throw new Error(`status ack returned ${res.status}`)
            const { acknowledged } = StatusAckResponseSchema.parse(await res.json())
            unacked = undefined
            // Overtaken on its way to the Management App, by the end of the leg or by more cap spend:
            // the tunnel has a newer final report, and the next poll collects it.
            if (!acknowledged) ending = undefined
        }

        const attempt = async (step: string, fn: () => Promise<void>): Promise<void> => {
            try {
                await fn()
            } catch (error) {
                emit('broker.request_failed', {
                    legId: request.legId,
                    step,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }

        const tick = async (): Promise<void> => {
            if (stopped) return
            let status: LocalStatusResponse | undefined
            try {
                const res = await local('GET', '/local/status')
                if (res.status !== 200) throw new Error(`local status returned ${res.status}`)
                status = LocalStatusResponseSchema.parse(await res.json())
                unreachable = 0
            } catch (error) {
                unreachable++
                emit('broker.request_failed', {
                    legId: request.legId,
                    step: 'local-status',
                    error: error instanceof Error ? error.message : String(error),
                })
            }
            if (stopped) return
            // The tunnel this broker was serving is gone and a fresh, unconfigured one answers in its place.
            if (sawConfigured && status !== undefined && !status.report) replaced = true
            const report = status?.report
            if (status && report && !replaced) {
                sawConfigured = true
                if (!TERMINAL_STATES.has(status.state)) {
                    await attempt('peer-key', () => brokerPeerKey(status))
                    await attempt('relay-token', () => brokerRelayToken(status))
                }
                // A flag already forwarded keeps coming back until the acknowledgement lands; it is
                // not news. A fresher flagged report replaces an unsent one; an unflagged read never does.
                const flagged = report.reason !== 'interval' && status.reportSeq !== forwardedSeq
                if (flagged) unsent = { report, seq: status.reportSeq }
                else if (!unsent && Date.now() - lastForwardAt >= tuning.statusIntervalMs) {
                    await attempt('status', () => forward(report))
                }
            }
            // Every poll, whatever the read did: the tunnel may be gone and this its last report.
            if (unsent) {
                const sending = unsent
                await attempt('status', async () => {
                    await forward(sending.report)
                    if (unsent === sending) unsent = undefined
                    forwardedSeq = sending.seq
                    unacked = sending.seq
                })
                if (unsent !== sending) {
                    const { terminal, reason, state } = sending.report
                    if (terminal) ending = { reason: 'terminal', state }
                    else if (reason === 'shutdown') ending = { reason: 'shutdown', state }
                }
            }
            if (ending) {
                // The tunnel holds its exit for this acknowledgement; one already gone needs none.
                if (status?.report && !replaced) await attempt('status-ack', acknowledge)
                else unacked = undefined
                if (ending && unacked === undefined) return end(ending)
            }
            if (replaced || unreachable >= tuning.maxUnreachablePolls) {
                // Its last flagged report outlives the tunnel: keep offering it for as long again.
                if (!unsent || ++orphanedPolls >= tuning.maxUnreachablePolls) return end({ reason: 'tunnel_gone' })
            }
            if (!ending && status?.report && !replaced) await attempt('status-ack', acknowledge)
            if (!stopped) timer = setTimeout(() => void tick(), tuning.pollMs)
        }
        void tick()

        return {
            stop: () => {
                if (!stopped) end({ reason: 'stopped' })
            },
            done,
        }
    }

    private async relaySession(
        request: Pick<ProvisionRequest, 'studyId' | 'jobId' | 'legId' | 'role' | 'peerOrgSlug'>,
        timeoutMs?: number,
    ) {
        const params = new URLSearchParams({
            legId: request.legId,
            studyId: request.studyId,
            jobId: request.jobId,
            role: request.role,
            peerOrgSlug: request.peerOrgSlug,
        })
        const res = await this.bma('GET', `/tunnel/relay-session?${params}`, undefined, timeoutMs)
        if (res.status !== 200) throw new Error(`relay-session: ${res.status} ${await res.text()}`)
        return RelaySessionResponseSchema.parse(await res.json())
    }

    private bma(
        method: string,
        path: string,
        body?: unknown,
        timeoutMs: number = BROKER_DEFAULTS.requestTimeoutMs,
    ): Promise<Response> {
        return this.fetchImpl(`${this.bmaUrl}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${this.orgJwt()}`,
                accept: 'application/json',
                ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
        })
    }
}
