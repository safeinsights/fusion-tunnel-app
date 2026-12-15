import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import jwt from 'jsonwebtoken'
import { FakeBma, ORG_JWT_AUDIENCE } from './fake-bma'
import { FakeSetupApp } from './fake-setup-app'
import { createIdentity } from '@/lib/identity'
import { signKeyBlob } from '@/schemas/bma'
import { makeOrgKey, type OrgKeypair } from '@/testing/fixtures'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json()

describe('FakeBma', () => {
    let bma: FakeBma
    let dpA: OrgKeypair
    let hub: OrgKeypair
    let setupA: FakeSetupApp
    let setupHub: FakeSetupApp

    beforeAll(async () => {
        dpA = makeOrgKey()
        hub = makeOrgKey()
        bma = new FakeBma({ relayEndpoint: 'ws://relay.test/ws', orgs: { 'dp-a': dpA.pem, 'si-hub': hub.pem } })
        await bma.start()
        setupA = new FakeSetupApp('dp-a', dpA, bma.url)
        setupHub = new FakeSetupApp('si-hub', hub, bma.url)
    })
    afterAll(() => bma.stop())

    const publish = async (setup: FakeSetupApp, legId = 'leg-a', jobId = 'job-x') => {
        const identity = createIdentity()
        const orgKey = setup === setupA ? dpA : hub
        const keySignature = signKeyBlob(orgKey.privateKey, {
            studyId: 'study-1',
            jobId,
            legId,
            connectionId: identity.connectionId,
            publicKey: identity.publicKey,
            popKey: identity.popKey,
        }).toString('base64url')
        const res = await fetch(`${bma.url}/tunnel/keys`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${setup.orgJwt()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ studyId: 'study-1', jobId, legId, ...identity.toIdentityResponse(), keySignature }),
        })
        return { identity, res }
    }

    it('requires an org-JWT from a registered org to publish and assigns generations per (study, leg, org)', async () => {
        const anonymous = await fetch(`${bma.url}/tunnel/keys`, { method: 'PUT', body: '{}' })
        expect(anonymous.status).toBe(401)
        const unknownOrg = new FakeSetupApp('dp-z', makeOrgKey(), bma.url)
        const unknown = await fetch(`${bma.url}/tunnel/keys`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${unknownOrg.orgJwt()}` },
            body: '{}',
        })
        expect(unknown.status).toBe(401)
        const forgedIss = jwt.sign({ iss: 'dp-a', aud: ORG_JWT_AUDIENCE }, makeOrgKey().privateKey, {
            algorithm: 'RS256',
            expiresIn: 60,
        })
        expect(
            (
                await fetch(`${bma.url}/tunnel/keys`, {
                    method: 'PUT',
                    headers: { authorization: `Bearer ${forgedIss}` },
                    body: '{}',
                })
            ).status,
        ).toBe(401)

        const first = await publish(setupA)
        expect(first.res.status).toBe(201)
        expect(await first.res.json()).toEqual({ generation: 1 })
        const second = await publish(setupA)
        expect(await second.res.json()).toEqual({ generation: 2 })
        const otherLeg = await publish(setupA, 'leg-b')
        expect(await otherLeg.res.json()).toEqual({ generation: 1 })
        const hubFirst = await publish(setupHub)
        expect(await hubFirst.res.json()).toEqual({ generation: 1 })
        expect(bma.latest('study-1', 'leg-a', 'dp-a')?.generation).toBe(2)
    })

    const freshBma = async () => {
        const fresh = new FakeBma({
            relayEndpoint: 'ws://relay.test/ws',
            orgs: { 'dp-a': dpA.pem, 'si-hub': hub.pem, 'dp-b': makeOrgKey().pem },
            relayTokenTtlS: 300,
        })
        await fresh.start()
        const row = (jobId: string) => ({
            studyId: 'study-1',
            jobId,
            legId: 'leg-a',
            ...createIdentity().toIdentityResponse(),
            keySignature: 'AAAA',
        })
        const as = (setup: FakeSetupApp) => ({ authorization: `Bearer ${setup.orgJwt()}` })
        return { fresh, row, as }
    }

    it('serves the peer key to a party of the leg under org-JWT only, 204 until the peer publishes', async () => {
        const { fresh, row, as } = await freshBma()
        try {
            const h = new FakeSetupApp('si-hub', hub, fresh.url)
            const a = new FakeSetupApp('dp-a', dpA, fresh.url)
            const url = `${fresh.url}/tunnel/peer-key?studyId=study-1&legId=leg-a`
            expect((await fetch(url)).status).toBe(401)
            // not a party until it has published into the leg
            expect((await fetch(url, { headers: as(h) })).status).toBe(403)
            fresh.publishKey(row('job-hub'), 'si-hub')
            expect((await fetch(`${fresh.url}/tunnel/peer-key?legId=leg-a`, { headers: as(h) })).status).toBe(400)
            expect((await fetch(url, { headers: as(h) })).status).toBe(204)
            const peer = row('job-a')
            fresh.publishKey(peer, 'dp-a')
            const served = await fetch(url, { headers: as(h) })
            expect(served.status).toBe(200)
            const body = await served.json()
            expect(body).toMatchObject({
                orgSlug: 'dp-a',
                generation: 1,
                connectionId: peer.connectionId,
                legId: 'leg-a',
            })
            expect(body).not.toHaveProperty('publishedAt')
            // each side gets the other's row, never its own
            expect(await json(await fetch(url, { headers: as(a) }))).toMatchObject({ orgSlug: 'si-hub' })
            // the route that issued tunnel credentials is gone
            expect((await fetch(`${fresh.url}/tunnel/credential`, { method: 'POST', headers: as(h) })).status).toBe(404)
            expect(fresh.advanceGeneration('study-1', 'leg-a', 'dp-a')).toBe(2)
            expect(fresh.advanceGeneration('study-1', 'leg-z', 'dp-a')).toBeUndefined()
            expect(await json(await fetch(url, { headers: as(h) }))).toMatchObject({ generation: 2 })
        } finally {
            await fresh.stop()
        }
    })

    it('issues one relay session per leg with the same nonce to both sides, only after publication', async () => {
        const { fresh, row, as } = await freshBma()
        try {
            const a = new FakeSetupApp('dp-a', dpA, fresh.url)
            const h = new FakeSetupApp('si-hub', hub, fresh.url)
            const sourceUrl = `${fresh.url}/tunnel/relay-session?legId=leg-a&studyId=study-1&jobId=job-a&role=source`
            expect((await fetch(sourceUrl, { headers: as(a) })).status).toBe(409)
            const own = row('job-a')
            fresh.publishKey(own, 'dp-a')
            fresh.publishKey(row('job-h'), 'si-hub')
            const sourceRes = await fetch(sourceUrl, { headers: as(a) })
            expect(sourceRes.status).toBe(200)
            const source = await json(sourceRes)
            const destination = await json(
                await fetch(
                    `${fresh.url}/tunnel/relay-session?legId=leg-a&studyId=study-1&jobId=job-h&role=destination`,
                    { headers: as(h) },
                ),
            )
            expect(source.relaySessionId).toBe(destination.relaySessionId)
            expect(source.sessionNonce).toBe(destination.sessionNonce)
            expect(source.peerOrgSlug).toBe('si-hub')
            expect(destination.peerOrgSlug).toBe('dp-a')
            expect(source.direction).toBe('dp-a->si-hub')
            expect(destination.direction).toBe('dp-a->si-hub')
            expect(source).not.toHaveProperty('credential')
            expect(source).not.toHaveProperty('credentialExpiresAt')
            const claims = jwt.decode(source.relayToken) as Record<string, unknown>
            expect(claims).toMatchObject({
                relaySessionId: source.relaySessionId,
                role: 'source',
                legId: 'leg-a',
                popKey: own.popKey,
            })
            // a refresh is the same org-JWT call: same session and nonce, and after a restart the
            // new token carries the newest published key
            const rekeyed = row('job-a')
            fresh.publishKey(rekeyed, 'dp-a')
            const refreshed = await json(await fetch(sourceUrl, { headers: as(a) }))
            expect(refreshed.relaySessionId).toBe(source.relaySessionId)
            expect(refreshed.sessionNonce).toBe(source.sessionNonce)
            expect((jwt.decode(refreshed.relayToken) as Record<string, unknown>).popKey).toBe(rekeyed.popKey)
            expect((await fetch(sourceUrl)).status).toBe(401)
            expect((await fetch(`${fresh.url}/tunnel/relay-session?legId=leg-a`, { headers: as(a) })).status).toBe(400)
        } finally {
            await fresh.stop()
        }
    })

    it('accepts a status report only from the org it names, for a leg and job that org published', async () => {
        const { fresh, row, as } = await freshBma()
        try {
            const a = new FakeSetupApp('dp-a', dpA, fresh.url)
            const h = new FakeSetupApp('si-hub', hub, fresh.url)
            fresh.publishKey(row('job-a'), 'dp-a')
            fresh.publishKey(row('job-h'), 'si-hub')
            const report = {
                studyId: 'study-1',
                jobId: 'job-a',
                legId: 'leg-a',
                orgSlug: 'dp-a',
                role: 'source',
                connectionId: createIdentity().connectionId,
                state: 'CHANNEL_UP',
                relayAdmitted: true,
                ownGeneration: 1,
                framesSent: 0,
                messagesSent: 0,
                messagesAcked: 0,
                messagesReceived: 0,
                roundsCompleted: 2,
                outboxDepth: 0,
                pendingAcks: 0,
                caps: {
                    consumed: { rounds: 2, responsePlaintextBytes: 10, queryPlaintextBytes: 20 },
                    budget: { roundsUsed: 2, responseBytesUsed: 10, queryBytesUsed: 20 },
                },
                peerKeyRejected: false,
                reason: 'interval',
                reportedAt: new Date().toISOString(),
            }
            const post = (setup: FakeSetupApp | undefined, body: unknown) =>
                fetch(`${fresh.url}/tunnel/status`, {
                    method: 'POST',
                    headers: { ...(setup ? as(setup) : {}), 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                })
            expect((await post(undefined, report)).status).toBe(401)
            expect((await post(h, report)).status).toBe(403) // the hub cannot report as dp-a
            expect((await post(a, { ...report, jobId: 'job-h' })).status).toBe(403)
            expect((await post(a, { ...report, legId: 'leg-b' })).status).toBe(403)
            expect((await post(a, { ...report, payload: 'smuggled' })).status).toBe(400)
            expect(fresh.reports).toHaveLength(0)
            expect((await post(a, report)).status).toBe(204)
            expect(fresh.reports).toHaveLength(1)

            const consumed = `${fresh.url}/tunnel/consumed?studyId=study-1&legId=leg-a`
            expect(await json(await fetch(consumed, { headers: as(h) }))).toEqual(report.caps.consumed)
            const outsider = new FakeSetupApp('dp-b', makeOrgKey(), fresh.url)
            fresh.registerOrg('dp-b', (outsider as unknown as { orgKey: OrgKeypair }).orgKey.pem)
            expect((await fetch(consumed, { headers: as(outsider) })).status).toBe(403)
        } finally {
            await fresh.stop()
        }
    })

    it('injects failures and latency', async () => {
        bma.failNext('/api/health', 1)
        expect((await fetch(`${bma.url}/api/health`)).status).toBe(503)
        expect((await fetch(`${bma.url}/api/health`)).status).toBe(200)
        bma.setLatency(5)
        expect((await fetch(`${bma.url}/nope`)).status).toBe(404)
        bma.setLatency(0)
    })
})
