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
import { mintRelayToken } from '@/testing/relay-tokens'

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

    it('flags near_limit once: more traffic does not outrun the acknowledgement', async () => {
        const { setup, tunnel } = await start(false)
        tunnel.configure(makeBundle({ relay: RELAY, role: 'source', caps: { maxRounds: 10 } }))
        vi.spyOn(tunnel.caps!, 'nearLimit').mockReturnValue(true)
        const deliver = () => tunnel.channel!.emit('delivery', { type: 'delivered', messageId: 'm', kind: 'query' })
        deliver()
        const offered = (await setup.get('/local/status')).body
        expect(offered.report.reason).toBe('near_limit')
        deliver()
        expect((await setup.get('/local/status')).body.reportSeq).toBe(offered.reportSeq)
        await setup.post('/local/status/ack', { reportSeq: offered.reportSeq })
        deliver()
        const after = (await setup.get('/local/status')).body
        expect(after.report.reason).toBe('interval')
        expect(after).not.toHaveProperty('reportSeq')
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

    it('holds its exit until a Setup App that is reading status has seen the terminal report', async () => {
        const { setup, tunnel } = await start()
        await setup.get('/local/status')
        const exits: number[] = []
        installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        tunnel.lifecycle.fail('ERRORED', 'boom')
        await new Promise((r) => setTimeout(r, 80))
        expect(exits).toEqual([])
        expect((await setup.get('/local/status')).body.report.reason).toBe('terminal')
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
        await stopping
        expect(exits).toEqual([0])
    })

    it('does not wait on a stop signal when nothing has been reading status', async () => {
        const { tunnel } = await start()
        const exits: number[] = []
        const policy = installExitPolicy(tunnel, { exit: (c) => exits.push(c), graceMs: 5, reportTimeoutMs: 10_000 })
        await policy.shutdown('SIGTERM')
        expect(exits).toEqual([0])
    })
})
