import { installExitPolicy } from '@/lib/exit'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { v4 as uuidv4 } from 'uuid'
import { FakeBma } from '@/testing/fake-bma'
import { FakeRelay } from '@/testing/fake-relay'
import { FakeSetupApp, type Broker, type BrokerOptions } from '@/testing/fake-setup-app'
import { createIdentity } from '@/lib/identity'
import { api, makeOrgKey, PROVISION_TOKEN, startTunnel, type OrgKeypair, type RunningTunnel } from '@/testing/fixtures'
import { poll200, until } from '@/testing/pair-harness'
import { makeBmaKey, mintRelayToken, testBmaKey } from '@/testing/relay-tokens'
import { signKeyBlob, StatusReportSchema, type StatusReport } from '@/schemas/bma'

// Brokered bring-up (v2 §17): the harness Setup Apps provision two tunnels through the fake BMA and
// then carry everything the tunnels need from it — the peer's key, replacement relay tokens — and
// everything they report to it. The tunnels themselves reach only the relay.

const TOKEN = 'local-api-token-for-tests-0123456789'

describe('Setup App broker end to end', () => {
    let bma: FakeBma
    let relay: FakeRelay
    let dpA: OrgKeypair
    let hub: OrgKeypair
    let setupA: FakeSetupApp
    let setupHub: FakeSetupApp
    const running: RunningTunnel[] = []
    const brokers: Broker[] = []
    const events: { event: string; fields: Record<string, unknown> }[] = []

    const startBma = async (relayTokenTtlS = 900) => {
        bma = new FakeBma({
            relayEndpoint: relay.wsUrl,
            orgs: { 'dp-a': dpA.pem, 'si-hub': hub.pem },
            relayTokenTtlS,
        })
        await bma.start()
        setupA = new FakeSetupApp('dp-a', dpA, bma.url)
        setupHub = new FakeSetupApp('si-hub', hub, bma.url)
    }

    beforeEach(async () => {
        dpA = makeOrgKey()
        hub = makeOrgKey()
        relay = new FakeRelay({ bmaPublicKeyPem: testBmaKey().publicPem, heartbeatIntervalMs: 5_000 })
        await relay.start()
        await startBma()
        events.length = 0
    })

    afterEach(async () => {
        for (const b of brokers) b.stop()
        brokers.length = 0
        for (const r of running) {
            r.tunnel.stop()
            await r.close()
        }
        running.length = 0
        await bma.stop()
        await relay.stop()
    })

    const tunnel = async () => {
        const r = await startTunnel({ env: { FUSION_HANDSHAKE_RETRY_MS: '50' } })
        running.push(r)
        return r
    }

    const sideRequest = (studyId: string, role: 'source' | 'destination') =>
        role === 'source'
            ? {
                  studyId,
                  jobId: 'job-a',
                  legId: 'leg-a',
                  role,
                  peerOrgSlug: 'si-hub',
                  peerOrgPublicKeyPem: hub.pem,
                  localApiToken: TOKEN,
              }
            : {
                  studyId,
                  jobId: 'job-hub',
                  legId: 'leg-a',
                  role,
                  peerOrgSlug: 'dp-a',
                  peerOrgPublicKeyPem: dpA.pem,
                  localApiToken: TOKEN,
              }

    const provision = async (
        r: RunningTunnel,
        studyId: string,
        role: 'source' | 'destination',
        extra: { caps?: Record<string, number>; capsConsumed?: 'bma' } = {},
        brokerOptions: BrokerOptions = {},
    ) => {
        const app = role === 'source' ? setupA : setupHub
        const request = { ...sideRequest(studyId, role), ...extra }
        const result = await app.provision(r.baseUrl, request)
        expect(result.configureStatus).toBe(200)
        const broker = app.broker(r.baseUrl, request, {
            pollMs: 25,
            statusIntervalMs: 200,
            onEvent: (event, fields) => events.push({ event, fields }),
            ...brokerOptions,
        })
        brokers.push(broker)
        return { result, broker }
    }

    const provisionPair = async (caps?: Record<string, number>) => {
        const studyId = `study-${uuidv4()}`
        const source = await tunnel()
        const destination = await tunnel()
        const src = await provision(source, studyId, 'source', { caps })
        const dst = await provision(destination, studyId, 'destination')
        await Promise.all([
            source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 }),
            destination.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 }),
        ])
        return { studyId, source, destination, src, dst }
    }

    it(
        'provisions, waits while the peer has not published, delivers the key, and the tunnels handshake and run a round',
        { timeout: 20_000 },
        async () => {
            const source = await tunnel()
            const studyId = `study-${uuidv4()}`
            const served: number[] = []
            bma.on('peerKeyServed', (_l, _o, g) => served.push(g))
            const src = await provision(source, studyId, 'source')
            expect(src.result.bundle.keyGeneration).toBe(1)
            expect(src.result.bundle.direction).toBe('dp-a->si-hub')
            expect(src.result.bundle).not.toHaveProperty('bma')
            // the Setup App polls the directory and sees 204 while the destination has not published
            await new Promise((r) => setTimeout(r, 150))
            expect(source.tunnel.lifecycle.state).toBe('CONFIGURED')
            expect(source.tunnel.control!.peerKeyStatus.awaitingPeerGeneration).toBe(1)
            expect(served).toEqual([])

            const destination = await tunnel()
            await provision(destination, studyId, 'destination')
            await Promise.all([
                source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 }),
                destination.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 }),
            ])
            expect(source.tunnel.lifecycle.history.map((t) => t.to)).toEqual([
                'CONFIGURED',
                'PEER_KEY_VERIFIED',
                'RELAY_ATTACHED',
                'CHANNEL_UP',
            ])
            expect(source.tunnel.control!.peerKeyStatus).toEqual({ rejected: false, lastSeenGeneration: 1 })
            expect(source.tunnel.channel!.verifiedPeer?.connectionId).toBe(destination.tunnel.identity.connectionId)
            expect(destination.tunnel.channel!.verifiedPeer?.connectionId).toBe(source.tunnel.identity.connectionId)

            const dst = api(destination.baseUrl, TOKEN)
            const srcApi = api(source.baseUrl, TOKEN)
            const { correlationId } = (await dst.post('/v1/request', { payload: { hello: 'world' } })).body
            const query = await poll200(() => srcApi.get('/v1/messages/next'), 'query')
            expect(query.payload).toEqual({ hello: 'world' })
            await srcApi.post('/v1/messages', { inReplyTo: correlationId, payload: { ok: true } })
            const response = await poll200(() => dst.get(`/v1/responses/${correlationId}`), 'response')
            expect(response.payload).toEqual({ ok: true })

            // status reports: forwarded by the Setup App, content-free, with legId and the source's cap counters
            const report = await until(
                () => bma.reports.find((r) => r.role === 'source' && r.roundsCompleted >= 1 && r.reason === 'interval'),
                5000,
                'interval report',
            )
            expect(StatusReportSchema.safeParse(report).success).toBe(true)
            expect(report).toMatchObject({
                studyId,
                legId: 'leg-a',
                orgSlug: 'dp-a',
                state: 'CHANNEL_UP',
                relayAdmitted: true,
                ownGeneration: 1,
                peerGeneration: 1,
                peerKeyRejected: false,
            })
            expect(report.caps?.consumed).toEqual({ rounds: 1, responsePlaintextBytes: 11, queryPlaintextBytes: 17 })
            expect(report.epochTag).toBe(source.tunnel.channel!.epochTag)
            expect(JSON.stringify(bma.reports)).not.toContain('world')
            expect(JSON.stringify(bma.reports)).not.toContain(TOKEN)
            expect(bma.reports.some((r) => r.reason === 'transition' && r.state === 'CHANNEL_UP')).toBe(true)
            // once the channel is up the Setup App stops polling the directory
            const servedAtUp = served.length
            await new Promise((r) => setTimeout(r, 200))
            expect(served.length).toBe(servedAtUp)
        },
    )

    it(
        'a blob that fails the pin is refused by the tunnel, not re-offered, and a valid later one is accepted',
        { timeout: 20_000 },
        async () => {
            const source = await tunnel()
            const studyId = `study-${uuidv4()}`
            await provision(source, studyId, 'source')
            // a compromised directory appends a row for the hub signed with some other key
            const destination = await tunnel()
            const impostorIdentity = destination.tunnel.identity
            bma.publishKey(
                {
                    studyId,
                    jobId: 'job-hub',
                    legId: 'leg-a',
                    ...impostorIdentity.toIdentityResponse(),
                    keySignature: signKeyBlob(makeOrgKey().privateKey, {
                        studyId,
                        jobId: 'job-hub',
                        legId: 'leg-a',
                        connectionId: impostorIdentity.connectionId,
                        publicKey: impostorIdentity.publicKey,
                        popKey: impostorIdentity.popKey,
                    }).toString('base64url'),
                },
                'si-hub',
            )
            await until(() => (source.tunnel.control!.peerKeyStatus.rejected ? true : undefined), 5000, 'rejection')
            await new Promise((r) => setTimeout(r, 150))
            expect(source.tunnel.lifecycle.state).toBe('CONFIGURED')
            expect(events.filter((e) => e.event === 'broker.peer_key_refused')).toHaveLength(1)
            // the Management App hears about it through the forwarded status
            await until(() => bma.reports.find((r) => r.role === 'source' && r.peerKeyRejected), 5000, 'flag reported')

            // the real hub Setup App provisions its tunnel (generation 2 for si-hub on this leg)
            const dst = await provision(destination, studyId, 'destination')
            expect(dst.result.generation).toBe(2)
            await source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 })
            expect(source.tunnel.control!.peerKeyStatus).toEqual({ rejected: false, lastSeenGeneration: 2 })
        },
    )

    it(
        'after a peer restart the survivor raises its flag, gets only the higher generation, and re-handshakes; re-provision re-seeds caps',
        { timeout: 30_000 },
        async () => {
            const { studyId, source, destination, src } = await provisionPair({ maxRounds: 10 })
            const dst = api(destination.baseUrl, TOKEN)
            const srcApi = api(source.baseUrl, TOKEN)
            const { correlationId } = (await dst.post('/v1/request', { payload: { n: 1 } })).body
            const query = await poll200(() => srcApi.get('/v1/messages/next'), 'query')
            await srcApi.post('/v1/messages', { inReplyTo: query.correlationId, payload: { ok: 1 } })
            await poll200(() => dst.get(`/v1/responses/${correlationId}`), 'response')
            await until(
                () => (bma.consumedFor(studyId, 'leg-a')?.rounds === 1 ? true : undefined),
                5000,
                'round reported',
            )

            // the source restarts: a fresh process, re-provisioned by its Setup App with capsConsumed from the BMA
            src.broker.stop()
            source.tunnel.stop()
            await source.close()
            const rejoined = new Promise<void>((resolve) =>
                destination.tunnel.channel!.once('peerRejoined', () => resolve()),
            )
            const source2 = await tunnel()
            const reprovisioned = await provision(source2, studyId, 'source', {
                caps: { maxRounds: 10 },
                capsConsumed: 'bma',
            })
            expect(reprovisioned.result.bundle.keyGeneration).toBe(2)
            expect(reprovisioned.result.bundle.capsConsumed).toEqual({
                rounds: 1,
                responsePlaintextBytes: 8,
                queryPlaintextBytes: 7,
            })
            expect(reprovisioned.result.bundle.relay.sessionId).toBe(destination.tunnel.bundle!.relay.sessionId)
            await rejoined
            await Promise.all([
                source2.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 }),
                until(
                    () =>
                        destination.tunnel.lifecycle.state === 'CHANNEL_UP' &&
                        destination.tunnel.channel!.verifiedPeer?.generation === 2
                            ? true
                            : undefined,
                    10_000,
                    'destination re-handshake',
                ),
            ])
            expect(destination.tunnel.control!.peerKeyStatus).toEqual({ rejected: false, lastSeenGeneration: 2 })
            expect(source2.tunnel.caps!.consumed().rounds).toBe(1)

            // a second round works on the new epoch and the budget continues from the re-seeded counters
            const src2 = api(source2.baseUrl, TOKEN)
            const second = (await dst.post('/v1/request', { payload: { n: 2 } })).body
            const q2 = await poll200(() => src2.get('/v1/messages/next'), 'query 2', 10_000)
            await src2.post('/v1/messages', { inReplyTo: q2.correlationId, payload: { ok: 2 } })
            const r2 = await poll200(() => dst.get(`/v1/responses/${second.correlationId}`), 'response 2', 10_000)
            expect(r2.budget).toMatchObject({ roundsUsed: 2, roundsMax: 10 })
        },
    )

    it('delivers a replacement relay token ahead of expiry', { timeout: 20_000 }, async () => {
        await bma.stop()
        await startBma(3)
        const source = await tunnel()
        const { result } = await provision(source, `study-${uuidv4()}`, 'source', {}, { tokenRefreshLeadMs: 1500 })
        const initialToken = result.bundle.relay.token
        await until(
            () => (source.tunnel.control!.currentRelayToken() !== initialToken ? true : undefined),
            6000,
            'token swapped',
        )
        // the broker logs the delivery once the tunnel's 200 is back, just after the swap is visible
        await until(
            () => (events.some((e) => e.event === 'broker.relay_token_delivered') ? true : undefined),
            2000,
            'delivery logged',
        )
        expect(result.bundle.relay.sessionId).toBe(source.tunnel.bundle!.relay.sessionId)
    })

    it('backs off when the tunnel keeps refusing the replacement relay token', { timeout: 20_000 }, async () => {
        await bma.stop()
        await startBma(5)
        const source = await tunnel()
        await provision(source, `study-${uuidv4()}`, 'source', {}, { tokenRefreshLeadMs: 4000, pollMs: 100 })
        vi.spyOn(source.tunnel.control!, 'setRelayToken').mockReturnValue({ ok: false, reason: 'too_far' })
        const refusals = () => events.filter((e) => e.event === 'broker.relay_token_refused')
        await until(() => (refusals().length > 0 ? true : undefined), 4000, 'first refusal')
        expect(refusals()[0]!.fields).toMatchObject({ status: 409, reason: 'too_far' })
        // 100 ms polls for 1.5 s would be ~15 tries; doubling from 200 ms allows three more
        await new Promise((r) => setTimeout(r, 1500))
        expect(refusals().length).toBeGreaterThanOrEqual(2)
        expect(refusals().length).toBeLessThanOrEqual(4)
    })

    it('forwards the terminal status with the code and reason, then stops', { timeout: 20_000 }, async () => {
        const { source, src } = await provisionPair()
        const terminal = new Promise<StatusReport>((resolve) =>
            bma.on('statusReceived', (r) => r.terminal && r.role === 'source' && resolve(r)),
        )
        source.tunnel.lifecycle.fail('ERRORED', 'test-induced failure')
        const report = await terminal
        expect(report.terminal).toEqual({ code: 'SESSION_ERRORED', reason: 'test-induced failure' })
        expect(report.state).toBe('ERRORED')
        expect(report.reason).toBe('terminal')
        expect(await src.broker.done).toEqual({ reason: 'terminal', state: 'ERRORED' })
    })

    it(
        'keeps brokering through Management App failures, and retries a flagged report',
        { timeout: 20_000 },
        async () => {
            const source = await tunnel()
            const studyId = `study-${uuidv4()}`
            await provision(source, studyId, 'source')
            bma.failNext('/tunnel/peer-key', 2)
            await until(
                () =>
                    events.some((e) => e.event === 'broker.request_failed' && e.fields.step === 'peer-key')
                        ? true
                        : undefined,
                5000,
                'a failed poll',
            )
            expect(source.tunnel.lifecycle.state).toBe('CONFIGURED')
            const destination = await tunnel()
            bma.failNext('/tunnel/status', 3)
            await provision(destination, studyId, 'destination')
            await source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 })
            // the CHANNEL_UP reports were flagged once; those that hit a failure still arrive
            await until(
                () =>
                    ['source', 'destination'].every((role) =>
                        bma.reports.some(
                            (r) => r.role === role && r.reason === 'transition' && r.state === 'CHANNEL_UP',
                        ),
                    )
                        ? true
                        : undefined,
                5000,
                'both transition reports',
            )
        },
    )

    it('one bad directory answer with a huge generation does not block later keys', { timeout: 20_000 }, async () => {
        const source = await tunnel()
        const studyId = `study-${uuidv4()}`
        // the directory once serves the hub's slot with a blob that cannot verify, numbered far ahead
        const bogus = createIdentity()
        let lies = 1
        const fetchImpl: typeof fetch = (input, init) => {
            if (String(input).includes('/tunnel/peer-key') && lies-- > 0) {
                const row = { studyId, jobId: 'job-hub', legId: 'leg-a', orgSlug: 'si-hub', generation: 4_000_000_000 }
                return Promise.resolve(
                    Response.json({ ...row, ...bogus.toIdentityResponse(), keySignature: 'AAAA' }, { status: 200 }),
                )
            }
            return fetch(input, init)
        }
        setupA = new FakeSetupApp('dp-a', dpA, bma.url, fetchImpl)
        await provision(source, studyId, 'source')
        const refused = () => events.find((e) => e.event === 'broker.peer_key_refused')
        await until(refused, 5000, 'the refusal')
        expect(refused()!.fields.status).toBe(422)
        await provision(await tunnel(), studyId, 'destination')
        expect(await source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 })).toBe('CHANNEL_UP')
    })

    it('puts the genuine key back when another one was delivered over it', { timeout: 20_000 }, async () => {
        const source = await tunnel()
        const studyId = `study-${uuidv4()}`
        await provision(source, studyId, 'source')
        // a genuine but dead key of the hub's, renumbered by whoever else holds the provisioning bearer
        const dead = createIdentity()
        const ids = { studyId, jobId: 'job-hub', legId: 'leg-a' }
        const { connectionId, publicKey, popKey } = dead
        const keySignature = signKeyBlob(hub.privateKey, { ...ids, connectionId, publicKey, popKey })
        const res = await api(source.baseUrl, PROVISION_TOKEN).post('/local/peer-key', {
            ...ids,
            orgSlug: 'si-hub',
            generation: 2 ** 32 - 1,
            ...dead.toIdentityResponse(),
            keySignature: keySignature.toString('base64url'),
        })
        expect(res.status).toBe(200)
        const destination = await tunnel()
        await provision(destination, studyId, 'destination')
        expect(await source.tunnel.lifecycle.waitFor('CHANNEL_UP', { timeoutMs: 10_000 })).toBe('CHANNEL_UP')
        expect(source.tunnel.channel!.verifiedPeer?.connectionId).toBe(destination.tunnel.identity.connectionId)
    })

    it('replaces a relay token the relay refused, long before its expiry', { timeout: 20_000 }, async () => {
        const { source } = await provisionPair()
        const { identity, bundle, channel } = source.tunnel
        const forged = mintRelayToken({
            relaySessionId: bundle!.relay.sessionId,
            role: 'source',
            fingerprint: identity.fingerprint,
            popKey: identity.popKey,
            key: makeBmaKey(),
            expiresInS: 950,
        })
        const setup = api(source.baseUrl, PROVISION_TOKEN)
        expect((await setup.post('/local/relay-token', { relayToken: forged })).status).toBe(200)
        channel!.relay.terminate()
        await until(() => (channel!.relay.admitted ? undefined : true), 2000, 'the drop')
        await until(() => (channel!.relay.admitted ? true : undefined), 10_000, 're-admission')
        expect(source.tunnel.lifecycle.state).toBe('CHANNEL_UP')
        expect(events.some((e) => e.event === 'broker.relay_token_delivered')).toBe(true)
    })

    it(
        'acknowledges the terminal report, so the tunnel need not wait out its handover',
        { timeout: 20_000 },
        async () => {
            const { source, src } = await provisionPair()
            const exited = new Promise<number>((resolve) =>
                installExitPolicy(source.tunnel, { exit: resolve, graceMs: 5, reportTimeoutMs: 60_000 }),
            )
            bma.failNext('/tunnel/status', 3)
            source.tunnel.lifecycle.fail('ERRORED', 'test-induced failure')
            expect(await exited).toBe(1)
            expect(bma.reports.some((r) => r.role === 'source' && r.reason === 'terminal')).toBe(true)
            expect(await src.broker.done).toEqual({ reason: 'terminal', state: 'ERRORED' })
        },
    )

    it('gives up once the tunnel is gone', { timeout: 20_000 }, async () => {
        const source = await tunnel()
        const { broker } = await provision(source, `study-${uuidv4()}`, 'source', {}, { maxUnreachablePolls: 3 })
        source.tunnel.stop()
        await source.close()
        expect(await broker.done).toEqual({ reason: 'tunnel_gone' })
    })

    it('forwards the shutdown report of a tunnel that was told to stop, then ends', { timeout: 20_000 }, async () => {
        const { source, src } = await provisionPair()
        const policy = installExitPolicy(source.tunnel, { exit: () => undefined, graceMs: 5 })
        await policy.shutdown('SIGTERM')
        expect(await src.broker.done).toEqual({ reason: 'shutdown', state: 'CHANNEL_UP' })
        expect(bma.reports.some((r) => r.role === 'source' && r.reason === 'shutdown')).toBe(true)
    })

    // A Setup App whose view of the tunnel and the Management App the test can bend.
    const bendable = () => {
        const bent: { replaced: boolean; hangPeerKey: boolean; onForward?: (report: StatusReport) => void } = {
            replaced: false,
            hangPeerKey: false,
        }
        const fetchImpl: typeof fetch = (input, init) => {
            const url = String(input)
            if (url.endsWith('/tunnel/status')) bent.onForward?.(JSON.parse(String(init!.body)) as StatusReport)
            if (bent.replaced && url.endsWith('/local/status')) {
                return Promise.resolve(Response.json({ state: 'AWAITING_CONFIG' }))
            }
            if (bent.hangPeerKey && url.includes('/tunnel/peer-key')) {
                const signal = init!.signal!
                return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
            }
            return fetch(input, init)
        }
        return { bent, app: new FakeSetupApp('dp-a', dpA, bma.url, fetchImpl) }
    }

    const brokerWith = async (app: FakeSetupApp, r: RunningTunnel, options: BrokerOptions = {}) => {
        const request = sideRequest(`study-${uuidv4()}`, 'source')
        expect((await app.provision(r.baseUrl, request)).configureStatus).toBe(200)
        const broker = app.broker(r.baseUrl, request, {
            pollMs: 25,
            statusIntervalMs: 200,
            onEvent: (event, fields) => events.push({ event, fields }),
            ...options,
        })
        brokers.push(broker)
        return broker
    }

    const failed = (step: string) => () =>
        events.some((e) => e.event === 'broker.request_failed' && e.fields.step === step) ? true : undefined

    it(
        'still forwards an unsent terminal report after a fresh tunnel has replaced the one it served',
        { timeout: 20_000 },
        async () => {
            const { bent, app } = bendable()
            const source = await tunnel()
            const broker = await brokerWith(app, source)
            await until(() => (bma.reports.length > 0 ? true : undefined), 5000, 'a first report')
            // Not just any failed forward: an interval report can fail first, with the terminal one unread.
            let tried = false
            bent.onForward = (report) => {
                tried ||= report.reason === 'terminal'
            }
            bma.failNext('/tunnel/status', 5)
            source.tunnel.lifecycle.fail('ERRORED', 'test-induced failure')
            await until(() => (tried ? true : undefined), 5000, 'a forward of the terminal report')
            bent.replaced = true
            expect(await broker.done).toEqual({ reason: 'terminal', state: 'ERRORED' })
            expect(bma.reports.at(-1)).toMatchObject({ reason: 'terminal', state: 'ERRORED' })
        },
    )

    // What happens in the tunnel while its shutdown report is on the way to the Management App.
    const stopWhile = async (duringForward: (source: RunningTunnel) => void) => {
        const { bent, app } = bendable()
        const source = await tunnel()
        const broker = await brokerWith(app, source)
        await until(() => (bma.reports.length > 0 ? true : undefined), 5000, 'a first report')
        bent.onForward = (report) => {
            if (report.reason !== 'shutdown') return
            bent.onForward = undefined
            duringForward(source)
        }
        const policy = installExitPolicy(source.tunnel, { exit: () => undefined, graceMs: 5 })
        const startedAt = Date.now()
        await policy.shutdown('SIGTERM')
        // released by an acknowledgement, not by the 10 s limit
        expect(Date.now() - startedAt).toBeLessThan(5_000)
        return broker.done
    }

    it('forwards the terminal report of a leg that ends during its shutdown', { timeout: 20_000 }, async () => {
        const end = await stopWhile((source) => source.tunnel.lifecycle.fail('ERRORED', 'ended while stopping'))
        expect(end).toEqual({ reason: 'terminal', state: 'ERRORED' })
        expect(bma.reports.at(-1)).toMatchObject({ reason: 'terminal', terminal: { reason: 'ended while stopping' } })
    })

    it('reports cap spend made while the shutdown report was being forwarded', { timeout: 20_000 }, async () => {
        const end = await stopWhile((source) => source.tunnel.caps!.recordQuery(1))
        expect(end).toMatchObject({ reason: 'shutdown' })
        expect(bma.reports.at(-1)).toMatchObject({ reason: 'shutdown', caps: { consumed: { rounds: 1 } } })
    })

    it('ends when the tunnel it served answers as unconfigured', { timeout: 20_000 }, async () => {
        const { bent, app } = bendable()
        const source = await tunnel()
        const broker = await brokerWith(app, source)
        await until(() => (bma.reports.length > 0 ? true : undefined), 5000, 'a first report')
        bent.replaced = true
        expect(await broker.done).toEqual({ reason: 'tunnel_gone' })
    })

    it(
        'bounds every request, so a Management App that never answers does not stall status',
        { timeout: 20_000 },
        async () => {
            const { bent, app } = bendable()
            bent.hangPeerKey = true
            const source = await tunnel()
            await brokerWith(app, source, { requestTimeoutMs: 100 })
            await until(failed('peer-key'), 5000, 'the hung call to time out')
            const before = bma.reports.length
            await until(() => (bma.reports.length > before ? true : undefined), 5000, 'status still forwarded')
        },
    )

    it('acknowledges a forwarded flag, so it is forwarded once', { timeout: 20_000 }, async () => {
        const { source } = await provisionPair()
        await until(
            () => (source.tunnel.control!.readStatus().report!.reason === 'interval' ? true : undefined),
            5000,
            'the CHANNEL_UP flag acknowledged',
        )
        const sent = bma.reports.filter((r) => r.role === 'source' && r.reason === 'transition')
        expect(sent).toHaveLength(1)
    })
})
