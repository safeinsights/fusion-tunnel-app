import { describe, it, expect, afterEach, vi } from 'vitest'
import { createIdentity, type Identity } from '@/lib/identity'
import { installExitPolicy } from '@/lib/exit'
import { signKeyBlob, StatusReportSchema, type PeerKeyResponse } from '@/schemas/bma'
import { LocalStatusResponseSchema } from '@/schemas/broker'
import {
    api,
    driveToChannelUp,
    LOCAL_API_TOKEN,
    makeBundle,
    makeOrgKey,
    PROVISION_TOKEN,
    startTunnel,
    testOrgKey,
    type RunningTunnel,
} from '@/testing/fixtures'
import { startPair, until } from '@/testing/pair-harness'
import { makeBmaKey, mintRelayToken, type MintOptions } from '@/testing/relay-tokens'

// The brokered half of the provisioning API: everything the tunnel used to fetch from the
// Management App now arrives from the Setup App over /local/*, and status leaves the same way.

// Nothing listens here, so an attach after a verified key fails fast and stays local.
const RELAY = { endpoint: 'ws://127.0.0.1:1/ws', sessionId: 'relay-session-1', token: 'relay-token' }

const peerBlob = (generation: number, identity: Identity = createIdentity(), key = testOrgKey()): PeerKeyResponse => ({
    studyId: 'study-1',
    jobId: 'job-peer',
    legId: 'leg-a',
    orgSlug: 'dp-a',
    generation,
    ...identity.toIdentityResponse(),
    keySignature: signKeyBlob(key.privateKey, {
        studyId: 'study-1',
        jobId: 'job-peer',
        legId: 'leg-a',
        connectionId: identity.connectionId,
        publicKey: identity.publicKey,
        popKey: identity.popKey,
    }).toString('base64url'),
})

// From PEER_KEY_VERIFIED (a key was delivered) to a channel that is up.
const up = (tunnel: RunningTunnel['tunnel']) => {
    tunnel.lifecycle.transition('RELAY_ATTACHED', 'test harness')
    tunnel.lifecycle.transition('CHANNEL_UP', 'test harness')
}

describe('brokered local routes', () => {
    let running: RunningTunnel

    afterEach(async () => {
        running?.tunnel.stop()
        await running?.close()
    })

    const start = async (configure = true) => {
        running = await startTunnel()
        if (configure) running.tunnel.configure(makeBundle({ relay: RELAY }))
        return { setup: api(running.baseUrl, PROVISION_TOKEN), tunnel: running.tunnel }
    }

    it('answers only the provisioning bearer: not anonymous callers, not the research container', async () => {
        await start()
        for (const client of [api(running.baseUrl), api(running.baseUrl, LOCAL_API_TOKEN)]) {
            expect((await client.get('/local/status')).status).toBe(401)
            expect((await client.post('/local/peer-key', peerBlob(1))).status).toBe(401)
            expect((await client.post('/local/relay-token', { relayToken: 'x' })).status).toBe(401)
        }
    })

    it('before configuration: status is state only and deliveries are not ready', async () => {
        const { setup } = await start(false)
        const status = await setup.get('/local/status')
        expect(status.body).toEqual({ state: 'AWAITING_CONFIG' })
        expect(LocalStatusResponseSchema.safeParse(status.body).success).toBe(true)
        expect((await setup.post('/local/peer-key', peerBlob(1))).status).toBe(503)
        expect((await setup.post('/local/relay-token', { relayToken: 'x' })).status).toBe(503)
    })

    it('raises the attention flag until the peer key arrives, and reports content-free status', async () => {
        const { setup, tunnel } = await start()
        const first = (await setup.get('/local/status')).body
        expect(LocalStatusResponseSchema.safeParse(first).success).toBe(true)
        expect(first).toMatchObject({ state: 'CONFIGURED', awaitingPeerGeneration: 1 })
        expect(StatusReportSchema.safeParse(first.report).success).toBe(true)
        expect(first.report).toMatchObject({
            studyId: 'study-1',
            legId: 'leg-a',
            orgSlug: 'si-hub',
            role: 'destination',
            state: 'CONFIGURED',
            ownGeneration: 1,
            peerKeyRejected: false,
            reason: 'interval',
        })
        expect(first.report).not.toHaveProperty('peerGeneration')
        expect(JSON.stringify(first)).not.toContain(LOCAL_API_TOKEN)

        const blob = peerBlob(3)
        const delivered = await setup.post('/local/peer-key', blob)
        expect(delivered.status).toBe(200)
        expect(delivered.body).toEqual({ state: 'PEER_KEY_VERIFIED', accepted: true, generation: 3 })
        expect(tunnel.channel!.verifiedPeer?.connectionId).toBe(blob.connectionId)
        const after = (await setup.get('/local/status')).body
        expect(after).not.toHaveProperty('awaitingPeerGeneration')
        expect(after.report.peerGeneration).toBe(3)

        // the same blob again is a no-op; an older one is refused without flagging an attack
        expect((await setup.post('/local/peer-key', blob)).body).toMatchObject({ accepted: false, generation: 3 })
        const stale = await setup.post('/local/peer-key', peerBlob(2))
        expect(stale.status).toBe(409)
        expect(stale.body).toMatchObject({ code: 'CONFLICT', reason: 'stale_generation' })
        expect(tunnel.control!.peerKeyStatus.rejected).toBe(false)
    })

    it('rejects a blob that fails the pin loudly, without advancing, and accepts a valid later one', async () => {
        const { setup, tunnel } = await start()
        const rejections: string[] = []
        tunnel.control!.on('peerKeyRejected', (reason) => rejections.push(reason))
        const forged = await setup.post('/local/peer-key', peerBlob(1, createIdentity(), makeOrgKey()))
        expect(forged.status).toBe(422)
        expect(forged.body).toMatchObject({ code: 'PEER_KEY_REJECTED', reason: 'bad_signature' })
        expect((await setup.post('/local/peer-key', { ...peerBlob(1), orgSlug: 'dp-b' })).body.reason).toBe('wrong_org')
        expect((await setup.post('/local/peer-key', { ...peerBlob(1), legId: 'leg-b' })).body.reason).toBe('wrong_leg')
        expect((await setup.post('/local/peer-key', { nope: true })).status).toBe(400)
        expect(rejections).toEqual(['bad_signature', 'wrong_org', 'wrong_leg'])
        expect(tunnel.lifecycle.state).toBe('CONFIGURED')
        const status = (await setup.get('/local/status')).body
        expect(status.report.peerKeyRejected).toBe(true)
        expect(status.awaitingPeerGeneration).toBe(1)

        expect((await setup.post('/local/peer-key', peerBlob(1))).status).toBe(200)
        expect((await setup.get('/local/status')).body.report.peerKeyRejected).toBe(false)
    })

    it('after a peer restart it asks for a strictly newer generation', async () => {
        const { setup, tunnel } = await start()
        await setup.post('/local/peer-key', peerBlob(4))
        tunnel.control!.peerRejoined()
        expect((await setup.get('/local/status')).body.awaitingPeerGeneration).toBe(5)
        // the directory still serves the old row: delivering it changes nothing
        const next = peerBlob(5)
        expect((await setup.post('/local/peer-key', next)).body).toMatchObject({ accepted: true, generation: 5 })
        expect((await setup.get('/local/status')).body).not.toHaveProperty('awaitingPeerGeneration')
        expect(tunnel.channel!.verifiedPeer?.generation).toBe(5)
    })

    it('swaps in a replacement relay token for its own session and role only', async () => {
        const { setup, tunnel } = await start()
        const identity = tunnel.identity
        const mint = (
            overrides: {
                relaySessionId?: string
                role?: 'source' | 'destination'
                fingerprint?: string
                expiresInS?: number
                overrides?: { exp?: number }
            } = {},
        ) =>
            mintRelayToken({
                relaySessionId: 'relay-session-1',
                role: 'destination',
                fingerprint: identity.fingerprint,
                popKey: identity.popKey,
                expiresInS: 600,
                ...overrides,
            })
        expect((await setup.get('/local/status')).body).not.toHaveProperty('relayTokenExpiresAt') // opaque fixture token
        expect(tunnel.control!.currentRelayToken()).toBe('relay-token')

        const token = mint()
        const delivered = await setup.post('/local/relay-token', { relayToken: token })
        expect(delivered.status).toBe(200)
        expect(tunnel.control!.currentRelayToken()).toBe(token)
        const status = (await setup.get('/local/status')).body
        expect(status.relayTokenExpiresAt).toBe(delivered.body.relayTokenExpiresAt)
        expect(Date.parse(status.relayTokenExpiresAt)).toBeGreaterThan(Date.now() + 500_000)

        for (const wrong of [mint({ relaySessionId: 'another-session' }), mint({ role: 'source' })]) {
            const res = await setup.post('/local/relay-token', { relayToken: wrong })
            expect(res.status).toBe(409)
        }
        // one the relay would refuse, or that would shorten what the tunnel holds, never replaces a good one
        const previousLaunch = createIdentity().fingerprint
        for (const [wrong, reason] of [
            [mint({ fingerprint: previousLaunch }), 'mismatch'],
            [mint({ expiresInS: -5 }), 'expired'],
            [mint({ expiresInS: 60 }), 'older'],
            // unverifiable here, so one outliving anything the issuer mints must not be held (EB-13)
            [mint({ expiresInS: 24 * 3600 }), 'too_far'],
        ] as const) {
            const res = await setup.post('/local/relay-token', { relayToken: wrong })
            expect(res.status).toBe(409)
            expect(res.body.reason).toBe(reason)
        }
        expect((await setup.post('/local/relay-token', { relayToken: 'not-a-jwt' })).status).toBe(400)
        // an expiry no timestamp can hold is not an expiry: refused, and status still answers
        for (const exp of [1e300, -1, 0]) {
            const res = await setup.post('/local/relay-token', { relayToken: mint({ overrides: { exp } }) })
            expect(res.status).toBe(400)
        }
        expect((await setup.get('/local/status')).status).toBe(200)
        expect((await setup.post('/local/relay-token', {})).status).toBe(400)
        expect(tunnel.control!.currentRelayToken()).toBe(token)
    })

    it('refuses a bundle whose first relay token outlives the configured maximum', async () => {
        const { setup, tunnel } = await start(false)
        const bundleWith = (expiresInS: number) =>
            makeBundle({
                relay: {
                    ...RELAY,
                    token: mintRelayToken({
                        relaySessionId: RELAY.sessionId,
                        role: 'destination',
                        fingerprint: tunnel.identity.fingerprint,
                        popKey: tunnel.identity.popKey,
                        expiresInS,
                    }),
                },
            })
        const refused = await setup.post('/local/configure', bundleWith(24 * 3600))
        expect(refused.status).toBe(400)
        expect(tunnel.bundle).toBeUndefined()
        expect((await setup.post('/local/configure', bundleWith(600))).status).toBe(200)
    })

    it('near a limit, flags any spend not yet acknowledged, under one number at a time', async () => {
        const { setup, tunnel } = await start(false)
        tunnel.configure(makeBundle({ relay: RELAY, role: 'source', caps: { maxRounds: 10 } }))
        const status = async () => (await setup.get('/local/status')).body
        const ack = (reportSeq: number) => setup.post('/local/status/ack', { reportSeq })
        for (let i = 0; i < 8; i++) tunnel.caps!.recordQuery(1)
        expect((await status()).report.reason).toBe('interval')

        tunnel.caps!.recordQuery(1)
        const first = await status()
        expect(first.report).toMatchObject({ reason: 'near_limit', caps: { consumed: { rounds: 9 } } })
        // spent after the broker's read and before its acknowledgement: still unreported
        tunnel.caps!.recordQuery(1)
        // a second reader seeing the newer count must not make the older acknowledgement cover it
        expect((await status()).reportSeq).toBe(first.reportSeq)
        await ack(first.reportSeq)
        const second = await status()
        expect(second.report).toMatchObject({ reason: 'near_limit', caps: { consumed: { rounds: 10 } } })
        expect(second.reportSeq).toBeGreaterThan(first.reportSeq)
        await ack(second.reportSeq)
        expect((await status()).report.reason).toBe('interval')
        // response bytes count too, not only delivered queries
        tunnel.caps!.recordResponse(100)
        expect((await status()).report.reason).toBe('near_limit')
    })

    it('refuses a generation the handshake cannot carry', async () => {
        const { setup, tunnel } = await start()
        expect((await setup.post('/local/peer-key', peerBlob(2 ** 32))).status).toBe(400)
        expect((await setup.post('/local/peer-key', peerBlob(Number.MAX_SAFE_INTEGER))).status).toBe(400)
        expect(tunnel.lifecycle.state).toBe('CONFIGURED')
        expect((await setup.post('/local/peer-key', peerBlob(2 ** 32 - 1))).status).toBe(200)
    })

    it('a renumbered blob cannot shut out the key the relay shows attached', async () => {
        const { setup, tunnel } = await start()
        const current = createIdentity()
        const renumbered = { ...peerBlob(1), generation: 2 ** 32 - 1 }
        expect((await setup.post('/local/peer-key', renumbered)).status).toBe(200)
        const genuine = peerBlob(2, current)
        expect((await setup.post('/local/peer-key', genuine)).body.reason).toBe('stale_generation')

        const { relay } = tunnel.channel!
        vi.spyOn(relay, 'peerAttached', 'get').mockReturnValue(true)
        relay.peer = { attached: true, fingerprint: current.fingerprint }
        tunnel.control!.peerRejoined(current.fingerprint)
        // still pin-verified: the relay's word replaces the ordering, never the signature
        const forged = peerBlob(3, current, makeOrgKey())
        expect((await setup.post('/local/peer-key', forged)).body.reason).toBe('bad_signature')
        expect((await setup.post('/local/peer-key', genuine)).body).toMatchObject({ accepted: true, generation: 2 })
        expect(tunnel.channel!.verifiedPeer?.connectionId).toBe(current.connectionId)
        expect((await setup.get('/local/status')).body).not.toHaveProperty('awaitingPeerGeneration')
    })

    it('does not take a key the peer has moved on from again under a higher number', async () => {
        const { setup, tunnel } = await start()
        const old = peerBlob(1)
        await setup.post('/local/peer-key', old)
        tunnel.control!.peerRejoined(createIdentity().fingerprint)
        const replay = await setup.post('/local/peer-key', { ...old, generation: 50 })
        expect(replay.status).toBe(409)
        expect(replay.body.reason).toBe('superseded')
        expect((await setup.post('/local/peer-key', peerBlob(2))).body).toMatchObject({ accepted: true, generation: 2 })
        expect((await setup.post('/local/peer-key', { ...old, generation: 51 })).body.reason).toBe('superseded')
    })

    it('ignores a stale PEER frame for a key already replaced, and stops asking once the channel is up', async () => {
        const { setup, tunnel } = await start()
        const first = createIdentity()
        await setup.post('/local/peer-key', peerBlob(1, first))
        await setup.post('/local/peer-key', peerBlob(2))
        // the relay still shows the peer's previous socket
        tunnel.control!.peerRejoined(first.fingerprint)
        expect((await setup.get('/local/status')).body).not.toHaveProperty('awaitingPeerGeneration')

        tunnel.control!.peerRejoined(createIdentity().fingerprint)
        expect((await setup.get('/local/status')).body.awaitingPeerGeneration).toBe(3)
        up(tunnel)
        expect((await setup.get('/local/status')).body).not.toHaveProperty('awaitingPeerGeneration')
    })

    it('with the channel up or closing, takes a newer key only after the relay signalled a peer restart', async () => {
        const { setup, tunnel } = await start()
        await setup.post('/local/peer-key', peerBlob(1))
        const held = tunnel.channel!.verifiedPeer
        up(tunnel)
        for (const state of ['CHANNEL_UP', 'CLOSING'] as const) {
            if (state === 'CLOSING') tunnel.lifecycle.transition('CLOSING', 'test')
            const res = await setup.post('/local/peer-key', peerBlob(2))
            expect(res.status).toBe(409)
            expect(res.body.reason).toBe('not_awaiting')
            expect(tunnel.channel!.verifiedPeer).toBe(held)
        }
        tunnel.control!.peerRejoined(createIdentity().fingerprint)
        expect((await setup.post('/local/peer-key', peerBlob(2))).body).toMatchObject({ accepted: true, generation: 2 })
    })

    it('offers a flagged report until it is acknowledged, keeps the terminal flag, and refuses deliveries after the end', async () => {
        const { setup, tunnel } = await start()
        await setup.get('/local/status')
        driveToChannelUp(tunnel)
        // a read whose answer is lost, or one by somebody else, does not consume the flag
        const offered = (await setup.get('/local/status')).body
        expect(offered.report).toMatchObject({ state: 'CHANNEL_UP', reason: 'transition' })
        expect((await setup.get('/local/status')).body).toMatchObject({
            reportSeq: offered.reportSeq,
            report: { reason: 'transition' },
        })
        // a newer flag is not cleared by the acknowledgement of an older one
        tunnel.lifecycle.transition('CLOSING', 'test')
        const newer = (await setup.get('/local/status')).body
        expect(newer.reportSeq).toBeGreaterThan(offered.reportSeq)
        expect((await setup.post('/local/status/ack', { reportSeq: offered.reportSeq })).status).toBe(200)
        expect((await setup.get('/local/status')).body.report.reason).toBe('transition')
        await setup.post('/local/status/ack', { reportSeq: newer.reportSeq })
        const cleared = (await setup.get('/local/status')).body
        expect(cleared.report.reason).toBe('interval')
        expect(cleared).not.toHaveProperty('reportSeq')
        expect((await setup.post('/local/status/ack', {})).status).toBe(400)
        expect((await api(running.baseUrl).post('/local/status/ack', { reportSeq: 1 })).status).toBe(401)

        tunnel.lifecycle.fail('ERRORED', 'test-induced failure')
        for (let i = 0; i < 2; i++) {
            const status = (await setup.get('/local/status')).body
            expect(status.report).toMatchObject({
                state: 'ERRORED',
                reason: 'terminal',
                terminal: { code: 'SESSION_ERRORED', reason: 'test-induced failure' },
            })
            expect(status).not.toHaveProperty('awaitingPeerGeneration')
            await setup.post('/local/status/ack', { reportSeq: status.reportSeq })
        }
        expect((await setup.post('/local/peer-key', peerBlob(9))).status).toBe(409)
        expect((await setup.post('/local/relay-token', { relayToken: 'x.y.z' })).status).toBe(409)
    })

    it('holds its exit until the terminal report is acknowledged: reading it is not enough', async () => {
        const { setup, tunnel } = await start()
        await setup.get('/local/status')
        const exits: number[] = []
        installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        tunnel.lifecycle.fail('ERRORED', 'boom')
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])
        const status = (await setup.get('/local/status')).body
        expect(status.report.reason).toBe('terminal')
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])
        await setup.post('/local/status/ack', { reportSeq: status.reportSeq })
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([1])
    })

    it('on a stop signal, holds out a shutdown report for the Setup App before exiting 0', async () => {
        const { setup, tunnel } = await start()
        await setup.get('/local/status')
        const exits: number[] = []
        const policy = installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        const stopping = policy.shutdown('SIGTERM')
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])
        const status = (await setup.get('/local/status')).body
        expect(status.report).toMatchObject({ state: 'CONFIGURED', reason: 'shutdown' })
        expect(StatusReportSchema.safeParse(status.report).success).toBe(true)
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])
        await setup.post('/local/status/ack', { reportSeq: status.reportSeq })
        await stopping
        expect(exits).toEqual([0])
    })

    it('does not exit on the acknowledgement of a shutdown report that spend has overtaken', async () => {
        const { setup, tunnel } = await start(false)
        tunnel.configure(makeBundle({ relay: RELAY, role: 'source', caps: { maxRounds: 10 } }))
        await setup.get('/local/status')
        const exits: number[] = []
        const policy = installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        const stopping = policy.shutdown('SIGTERM')
        const ack = (reportSeq: number) => setup.post('/local/status/ack', { reportSeq })
        const first = (await setup.get('/local/status')).body
        expect(first.report).toMatchObject({ reason: 'shutdown', caps: { consumed: { rounds: 0 } } })
        // the channel is still up while the report is being forwarded, and a query is served
        tunnel.caps!.recordQuery(1)
        expect((await ack(first.reportSeq)).body.acknowledged).toBe(false)
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])

        const second = (await setup.get('/local/status')).body
        expect(second.report).toMatchObject({ reason: 'shutdown', caps: { consumed: { rounds: 1 } } })
        expect(second.reportSeq).toBeGreaterThan(first.reportSeq)
        expect((await ack(second.reportSeq)).body.acknowledged).toBe(true)
        await stopping
        expect(exits).toEqual([0])
    })

    it('says when an acknowledgement is for a report a newer one has replaced', async () => {
        const { setup, tunnel } = await start()
        tunnel.control!.flagShutdown()
        const shutdown = (await setup.get('/local/status')).body
        tunnel.lifecycle.fail('ERRORED', 'boom')
        const stale = await setup.post('/local/status/ack', { reportSeq: shutdown.reportSeq })
        expect(stale.status).toBe(200)
        expect(stale.body).toEqual({ state: 'ERRORED', acknowledged: false })
        const terminal = (await setup.get('/local/status')).body
        const ack = () => setup.post('/local/status/ack', { reportSeq: terminal.reportSeq })
        expect((await ack()).body.acknowledged).toBe(true)
        expect((await ack()).body.acknowledged).toBe(true)
    })

    it('does not wait on a stop signal when nothing has been reading status', async () => {
        const { tunnel } = await start()
        const exits: number[] = []
        const policy = installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        await policy.shutdown('SIGTERM')
        expect(exits).toEqual([0])
    })
})

describe('a relay token the relay refuses', () => {
    const FAST = { FUSION_RECONNECT_MIN_MS: '50', FUSION_RECONNECT_MAX_MS: '100' }

    const heldForgery = async (env: Record<string, string> = {}) => {
        const pair = await startPair({ env: FAST, sourceEnv: env })
        await pair.connect()
        const { tunnel, baseUrl } = pair.source
        const setup = api(baseUrl, PROVISION_TOKEN)
        const mint = (options: Partial<MintOptions> = {}) =>
            mintRelayToken({
                relaySessionId: pair.relaySessionId,
                role: 'source',
                fingerprint: tunnel.identity.fingerprint,
                popKey: tunnel.identity.popKey,
                ...options,
            })
        const deliver = (relayToken: string) => setup.post('/local/relay-token', { relayToken })
        const forged = mint({ key: makeBmaKey(), expiresInS: 950 })
        expect((await deliver(forged)).status).toBe(200)
        expect((await deliver(mint())).body.reason).toBe('older')
        tunnel.channel!.relay.terminate()
        return { pair, tunnel, setup, mint, deliver, forged }
    }

    it('is flagged at once, and gives way to a genuine one that expires sooner', { timeout: 20_000 }, async () => {
        const { pair, tunnel, setup, mint, deliver, forged } = await heldForgery()
        const status = async () => (await setup.get('/local/status')).body
        const flagged = await until(async () => ((await status()).relayTokenRefused ? status() : undefined))
        expect(LocalStatusResponseSchema.safeParse(flagged).success).toBe(true)
        expect((await deliver(forged)).body.reason).toBe('refused')
        expect((await deliver(mint())).status).toBe(200)
        expect(await status()).not.toHaveProperty('relayTokenRefused')
        await until(() => (tunnel.channel!.relay.admitted ? true : undefined))
        expect(tunnel.lifecycle.state).toBe('CHANNEL_UP')
        // it expires later than the genuine one, so only the memory of the refusal keeps it out
        expect((await deliver(forged)).body.reason).toBe('refused')
        await pair.close()
    })

    it('does not end the leg over a token that has since been replaced', async () => {
        const running = await startTunnel({ env: { FUSION_RELAY_REFUSED_MAX_MS: '100' } })
        const { tunnel } = running
        const mint = (expiresInS: number) =>
            mintRelayToken({
                relaySessionId: RELAY.sessionId,
                role: 'destination',
                fingerprint: tunnel.identity.fingerprint,
                popKey: tunnel.identity.popKey,
                expiresInS,
            })
        const [old, replacement] = [mint(600), mint(700)]
        tunnel.configure(makeBundle({ relay: { ...RELAY, token: old } }))
        // Nothing dials before a peer key arrives, so these are the only refusals the tunnel sees.
        const refuse = (token: string) => tunnel.channel!.relay.emit('tokenRefused', token, 'AUTH_TOKEN_INVALID')
        refuse(old)
        // the replacement lands while a dial with the old token is under way, and that dial is refused
        expect(tunnel.control!.setRelayToken(replacement).ok).toBe(true)
        await new Promise((r) => setTimeout(r, 150))
        refuse(old)
        expect(tunnel.lifecycle.state).toBe('CONFIGURED')
        expect(tunnel.control!.readStatus()).not.toHaveProperty('relayTokenRefused')
        refuse(replacement)
        expect(tunnel.lifecycle.state).toBe('ERRORED')
        tunnel.stop()
        await running.close()
    })

    it('ends the leg when nothing better ever arrives', { timeout: 20_000 }, async () => {
        const { pair, tunnel } = await heldForgery({ FUSION_RELAY_REFUSED_MAX_MS: '400' })
        expect(await tunnel.lifecycle.waitFor('ERRORED', { timeoutMs: 5_000 })).toBe('ERRORED')
        expect(tunnel.lifecycle.history.at(-1)!.reason).toBe('the relay kept refusing the relay token')
        await pair.close()
    })
})
