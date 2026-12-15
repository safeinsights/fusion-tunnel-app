import { EventEmitter } from 'node:events'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { v4 as uuidv4 } from 'uuid'
import {
    PublishKeyRequestSchema,
    StatusReportSchema,
    type PeerKeyResponse,
    type PublishKeyRequest,
    type StatusReport,
} from '@/schemas/bma'
import type { CapsConsumed, Role } from '@/schemas/provisioning'
import { mintRelayToken, testBmaKey, type BmaKeypair } from '@/testing/relay-tokens'

// In-repo test double for the Management App's fusion extensions (plan Phase 6), built on
// schemas/bma.ts so it doubles as the BMA team's executable contract. Directory rows and the
// generation counter are keyed by (study, leg, org); one relay session and one nonce per leg;
// run groups become visible only when every leg is launch-eligible and a launch-window expiry
// fails all legs atomically; status ingestion retains the cap counters and serves them back as
// capsConsumed. Every route is Setup-App-facing (v2 §17): the tunnel never calls here. Org-JWT
// authentication is real (RS256 against registered org keys, `aud`, `exp`, bounded age), and a
// caller only reaches a leg it has published a key into.

export const ORG_JWT_AUDIENCE = 'safeinsights:bma'

export type DirectoryRow = PublishKeyRequest & { orgSlug: string; generation: number; publishedAt: number }

export type LegSession = {
    relaySessionId: string
    sessionNonce: string
}

export type FakeBmaOptions = {
    key?: BmaKeypair
    relayEndpoint: string
    /** org slug → SPKI PEM; org-JWTs are verified against these. */
    orgs?: Record<string, string>
    relayTokenTtlS?: number
    /** Bind address; 127.0.0.1 by default, 0.0.0.0 for compose. */
    host?: string
}

export interface FakeBmaEvents {
    keyPublished: [row: DirectoryRow]
    peerKeyServed: [legId: string, forOrg: string, generation: number]
    relaySessionIssued: [legId: string, role: Role, orgSlug: string]
    statusReceived: [report: StatusReport]
    unauthorized: [path: string, reason: string]
}

type Auth = { kind: 'org'; orgSlug: string } | { kind: 'none'; reason: string }

export class FakeBma extends EventEmitter<FakeBmaEvents> {
    readonly key: BmaKeypair
    readonly rows: DirectoryRow[] = []
    readonly sessions = new Map<string, LegSession>() // `${studyId}/${legId}`
    readonly reports: StatusReport[] = []
    readonly orgs: Record<string, string>
    /** Pending failures to inject: path prefix → count. */
    private failures = new Map<string, number>()
    private latencyMs = 0
    private readonly server: http.Server
    private port = 0

    constructor(readonly options: FakeBmaOptions) {
        super()
        this.key = options.key ?? testBmaKey()
        this.orgs = { ...options.orgs }
        this.server = http.createServer((req, res) => void this.handle(req, res))
    }

    async start(port = 0): Promise<string> {
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject)
            this.server.listen(port, this.options.host ?? '127.0.0.1', () => resolve())
        })
        const address = this.server.address()
        this.port = typeof address === 'object' && address ? address.port : port
        return this.url
    }

    get url(): string {
        return `http://127.0.0.1:${this.port}`
    }

    async stop(): Promise<void> {
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
    }

    // ---- test hooks ---------------------------------------------------------------------------

    registerOrg(orgSlug: string, publicKeyPem: string): void {
        this.orgs[orgSlug] = publicKeyPem
    }

    /** Publish a row directly (a "Setup App" that already signed). Returns the assigned generation. */
    publishKey(row: PublishKeyRequest, orgSlug: string): number {
        const generation = this.nextGeneration(row.studyId, row.legId, orgSlug)
        const stored: DirectoryRow = { ...row, orgSlug, generation, publishedAt: Date.now() }
        this.rows.push(stored)
        this.emit('keyPublished', stored)
        return generation
    }

    /** Re-append the latest row for (study, leg, org) under a new generation. */
    advanceGeneration(studyId: string, legId: string, orgSlug: string): number | undefined {
        const latest = this.latest(studyId, legId, orgSlug)
        if (!latest) return undefined
        const { generation: _g, publishedAt: _p, orgSlug: _o, ...row } = latest
        return this.publishKey(row, orgSlug)
    }

    /** Make the next `count` requests to paths starting with `prefix` fail with 503. */
    failNext(prefix: string, count = 1): void {
        this.failures.set(prefix, (this.failures.get(prefix) ?? 0) + count)
    }

    setLatency(ms: number): void {
        this.latencyMs = ms
    }

    latest(studyId: string, legId: string, orgSlug: string): DirectoryRow | undefined {
        return this.rows
            .filter((r) => r.studyId === studyId && r.legId === legId && r.orgSlug === orgSlug)
            .sort((a, b) => b.generation - a.generation)[0]
    }

    /** Last reported cap counters for a source leg — what a re-provision re-seeds from. */
    consumedFor(studyId: string, legId: string): CapsConsumed | undefined {
        const last = [...this.reports]
            .reverse()
            .find((r) => r.studyId === studyId && r.legId === legId && r.role === 'source' && r.caps)
        return last?.caps?.consumed
    }

    /** Session (id + nonce) for a leg; created on first use so both sides get the same values. */
    sessionFor(studyId: string, legId: string): LegSession {
        const key = `${studyId}/${legId}`
        let session = this.sessions.get(key)
        if (!session) {
            session = { relaySessionId: `rs-${uuidv4()}`, sessionNonce: randomBytes(32).toString('base64url') }
            this.sessions.set(key, session)
        }
        return session
    }

    // ---- http -------------------------------------------------------------------------------

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://bma')
        if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs))
        for (const [prefix, count] of this.failures) {
            if (count > 0 && url.pathname.startsWith(prefix)) {
                this.failures.set(prefix, count - 1)
                return this.json(res, 503, { error: 'injected failure' })
            }
        }
        const body = await this.readJson(req)
        const auth = this.authenticate(req)
        try {
            switch (`${req.method} ${url.pathname}`) {
                case 'PUT /tunnel/keys':
                    return this.putKeys(res, auth, body)
                case 'GET /tunnel/peer-key':
                    return this.getPeerKey(res, auth, url)
                case 'GET /tunnel/relay-session':
                    return this.getRelaySession(res, auth, url)
                case 'POST /tunnel/status':
                    return this.postStatus(res, auth, body)
                case 'GET /tunnel/consumed':
                    return this.getConsumed(res, auth, url)
                case 'GET /api/health':
                    return this.json(res, 200, { success: true })
                case 'GET /api/public-key':
                    // harness only: lets a containerized fake relay learn the BMA verification key
                    return this.json(res, 200, { pem: this.key.publicPem })
                case 'POST /api/orgs': {
                    // harness only: a containerized fake Setup App registers its freshly generated org key
                    const b = body as { slug?: string; pem?: string }
                    if (!b?.slug || !b.pem) return this.json(res, 400, { error: 'slug and pem required' })
                    this.registerOrg(b.slug, b.pem)
                    return this.json(res, 201, { slug: b.slug })
                }
                default:
                    return this.json(res, 404, { error: 'not found' })
            }
        } catch (error) {
            this.json(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
    }

    private authenticate(req: http.IncomingMessage): Auth {
        const header = req.headers.authorization
        const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1]
        if (!token) return { kind: 'none', reason: 'missing bearer' }
        const decoded = jwt.decode(token)
        if (!decoded || typeof decoded !== 'object') return { kind: 'none', reason: 'undecodable' }
        const iss = typeof decoded.iss === 'string' ? decoded.iss : undefined
        const orgKey = iss ? this.orgs[iss] : undefined
        if (!iss || !orgKey) return { kind: 'none', reason: 'unknown org' }
        try {
            jwt.verify(token, orgKey, { algorithms: ['RS256'], audience: ORG_JWT_AUDIENCE, maxAge: '10m' })
            return { kind: 'org', orgSlug: iss }
        } catch (error) {
            return { kind: 'none', reason: `org-jwt: ${error instanceof Error ? error.message : 'invalid'}` }
        }
    }

    private requireOrg(res: http.ServerResponse, auth: Auth, path: string): string | undefined {
        if (auth.kind === 'org') return auth.orgSlug
        this.emit('unauthorized', path, auth.reason)
        this.json(res, 401, { error: 'org-JWT required' })
        return undefined
    }

    /** In production the leg's parties come from the study record; here a party is an org that published into it. */
    private isParty(studyId: string, legId: string, orgSlug: string): boolean {
        return this.latest(studyId, legId, orgSlug) !== undefined
    }

    private putKeys(res: http.ServerResponse, auth: Auth, body: unknown): void {
        const orgSlug = this.requireOrg(res, auth, '/tunnel/keys')
        if (!orgSlug) return
        const parsed = PublishKeyRequestSchema.safeParse(body)
        if (!parsed.success)
            return this.json(res, 400, {
                error: 'invalid key blob',
                issues: parsed.error.issues.map((i) => i.path.join('.')),
            })
        const generation = this.publishKey(parsed.data, orgSlug)
        this.json(res, 201, { generation })
    }

    private getPeerKey(res: http.ServerResponse, auth: Auth, url: URL): void {
        const orgSlug = this.requireOrg(res, auth, '/tunnel/peer-key')
        if (!orgSlug) return
        const studyId = url.searchParams.get('studyId')
        const legId = url.searchParams.get('legId')
        if (!studyId || !legId) return this.json(res, 400, { error: 'studyId and legId required' })
        if (!this.isParty(studyId, legId, orgSlug)) return this.json(res, 403, { error: 'not a party of this leg' })
        const peerRow = this.rows
            .filter((r) => r.studyId === studyId && r.legId === legId && r.orgSlug !== orgSlug)
            .sort((a, b) => b.generation - a.generation)[0]
        if (!peerRow) {
            res.writeHead(204)
            res.end()
            return
        }
        const { publishedAt: _p, ...blob } = peerRow
        const response: PeerKeyResponse = blob
        this.emit('peerKeyServed', legId, orgSlug, peerRow.generation)
        this.json(res, 200, response)
    }

    private getRelaySession(res: http.ServerResponse, auth: Auth, url: URL): void {
        const orgSlug = this.requireOrg(res, auth, '/tunnel/relay-session')
        if (!orgSlug) return
        const legId = url.searchParams.get('legId')
        const studyId = url.searchParams.get('studyId')
        const jobId = url.searchParams.get('jobId')
        const role = url.searchParams.get('role')
        if (!legId || !studyId || !jobId || (role !== 'source' && role !== 'destination'))
            return this.json(res, 400, { error: 'studyId, jobId, legId and role required' })
        // Minted only after the caller's key is published (v2 §4.3): the token embeds its popKey.
        const row = this.latest(studyId, legId, orgSlug)
        if (!row) return this.json(res, 409, { error: 'publish the tunnel key before requesting a relay session' })
        const peerRow = this.rows.find((r) => r.studyId === studyId && r.legId === legId && r.orgSlug !== orgSlug)
        // In production the leg's orgs come from the study record; the harness Setup App declares the peer.
        const peerOrgSlug = url.searchParams.get('peerOrgSlug') ?? peerRow?.orgSlug ?? 'unknown'
        const [sourceOrg, destinationOrg] = role === 'source' ? [orgSlug, peerOrgSlug] : [peerOrgSlug, orgSlug]
        const session = this.sessionFor(studyId, legId)
        const ttl = this.options.relayTokenTtlS ?? 900
        const relayToken = mintRelayToken({
            relaySessionId: session.relaySessionId,
            role,
            fingerprint: row.fingerprint,
            popKey: Buffer.from(row.popKey, 'base64url'),
            studyId,
            jobId,
            legId,
            expiresInS: ttl,
            key: this.key,
        })
        this.emit('relaySessionIssued', legId, role, orgSlug)
        this.json(res, 200, {
            relayEndpoint: this.options.relayEndpoint,
            relaySessionId: session.relaySessionId,
            relayToken,
            relayTokenExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
            role,
            direction: `${sourceOrg}->${destinationOrg}`,
            peerOrgSlug,
            sessionNonce: session.sessionNonce,
        })
    }

    private postStatus(res: http.ServerResponse, auth: Auth, body: unknown): void {
        const orgSlug = this.requireOrg(res, auth, '/tunnel/status')
        if (!orgSlug) return
        const parsed = StatusReportSchema.safeParse(body)
        if (!parsed.success)
            return this.json(res, 400, {
                error: 'invalid status report',
                issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            })
        // A Setup App forwards only its own tunnel's report: its org, a leg it is a party of, its own job.
        const own = this.latest(parsed.data.studyId, parsed.data.legId, orgSlug)
        if (parsed.data.orgSlug !== orgSlug || !own || own.jobId !== parsed.data.jobId) {
            return this.json(res, 403, { error: 'report does not match the caller' })
        }
        this.reports.push(parsed.data)
        this.emit('statusReceived', parsed.data)
        res.writeHead(204)
        res.end()
    }

    private getConsumed(res: http.ServerResponse, auth: Auth, url: URL): void {
        const orgSlug = this.requireOrg(res, auth, '/tunnel/consumed')
        if (!orgSlug) return
        const studyId = url.searchParams.get('studyId')
        const legId = url.searchParams.get('legId')
        if (!studyId || !legId) return this.json(res, 400, { error: 'studyId and legId required' })
        if (!this.isParty(studyId, legId, orgSlug)) return this.json(res, 403, { error: 'not a party of this leg' })
        const consumed = this.consumedFor(studyId, legId)
        if (!consumed) {
            res.writeHead(204)
            res.end()
            return
        }
        this.json(res, 200, consumed)
    }

    private nextGeneration(studyId: string, legId: string, orgSlug: string): number {
        return (this.latest(studyId, legId, orgSlug)?.generation ?? 0) + 1
    }

    private async readJson(req: http.IncomingMessage): Promise<unknown> {
        if (req.method === 'GET' || req.method === 'HEAD') return undefined
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        if (!chunks.length) return undefined
        try {
            return JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
            return undefined
        }
    }

    private json(res: http.ServerResponse, status: number, body: unknown): void {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
    }
}
