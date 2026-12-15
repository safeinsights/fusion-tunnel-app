import { FakeSetupApp, type Broker } from '@/testing/fake-setup-app'
import { makeOrgKey } from '@/testing/fixtures'
import { brokerOptions, env, envJson, waitForHttp } from './env'

// Compose entrypoint standing in for every enclave's Setup App at once: generates an org key per
// org, registers it with the fake BMA, provisions each tunnel over its enclave-local API and then
// brokers for it until its leg ends (peer key, relay-token refresh, status): the tunnels reach
// nothing but the relay, so this container is their only path to the BMA. It exits 0 once every
// leg has CLOSED, 1 if any ended otherwise. In production each enclave runs its own Setup App and
// holds its own org key; one container plays them all here because compose is one host.

type Leg = {
    legId: string
    sourceOrg: string
    destinationOrg: string
    sourceTunnelUrl: string
    destinationTunnelUrl: string
    sourceToken: string
    destinationToken: string
    /** Each tunnel container's own FUSION_PROVISION_TOKEN. */
    sourceProvisionToken: string
    destinationProvisionToken: string
    caps?: Record<string, number>
}

const main = async () => {
    const bmaUrl = env('BMA_URL')
    const studyId = env('STUDY_ID', 'study-compose')
    const legs = envJson<Leg[]>('SETUP_LEGS')
    await waitForHttp(`${bmaUrl}/api/health`)

    const orgs = new Set(legs.flatMap((l) => [l.sourceOrg, l.destinationOrg]))
    const keys = new Map<string, ReturnType<typeof makeOrgKey>>()
    const apps = new Map<string, FakeSetupApp>()
    for (const org of orgs) {
        const key = makeOrgKey()
        keys.set(org, key)
        const res = await fetch(`${bmaUrl}/api/orgs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ slug: org, pem: key.pem }),
        })
        if (res.status !== 201) throw new Error(`register org ${org}: ${res.status}`)
        apps.set(org, new FakeSetupApp(org, key, bmaUrl))
    }

    const brokers: Broker[] = []
    const onEvent = (event: string, fields: Record<string, unknown>) =>
        console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }))

    for (const leg of legs) {
        await waitForHttp(`${leg.sourceTunnelUrl}/health`)
        await waitForHttp(`${leg.destinationTunnelUrl}/health`)
        const sourceRequest = {
            studyId,
            jobId: `job-${leg.sourceOrg}`,
            legId: leg.legId,
            role: 'source' as const,
            peerOrgSlug: leg.destinationOrg,
            peerOrgPublicKeyPem: keys.get(leg.destinationOrg)!.pem,
            localApiToken: leg.sourceToken,
            provisionToken: leg.sourceProvisionToken,
            caps: leg.caps,
        }
        const destinationRequest = {
            studyId,
            jobId: `job-${leg.destinationOrg}`,
            legId: leg.legId,
            role: 'destination' as const,
            peerOrgSlug: leg.sourceOrg,
            peerOrgPublicKeyPem: keys.get(leg.sourceOrg)!.pem,
            localApiToken: leg.destinationToken,
            provisionToken: leg.destinationProvisionToken,
        }
        const source = await apps.get(leg.sourceOrg)!.provision(leg.sourceTunnelUrl, sourceRequest)
        const destination = await apps.get(leg.destinationOrg)!.provision(leg.destinationTunnelUrl, destinationRequest)
        console.log(
            JSON.stringify({
                event: 'setup.provisioned',
                legId: leg.legId,
                source: source.configureStatus,
                destination: destination.configureStatus,
                generation: source.generation,
            }),
        )
        if (source.configureStatus !== 200 || destination.configureStatus !== 200)
            throw new Error(`configure failed on ${leg.legId}`)
        brokers.push(
            apps.get(leg.sourceOrg)!.broker(leg.sourceTunnelUrl, sourceRequest, brokerOptions(onEvent)),
            apps.get(leg.destinationOrg)!.broker(leg.destinationTunnelUrl, destinationRequest, brokerOptions(onEvent)),
        )
    }
    console.log(JSON.stringify({ event: 'setup.provisioned_all', legs: legs.length }))

    const stop = () => brokers.forEach((b) => b.stop())
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    const ends = await Promise.all(brokers.map((b) => b.done))
    console.log(JSON.stringify({ event: 'setup.done', legs: legs.length, ends }))
    if (ends.some((e) => e.reason !== 'stopped' && e.state !== 'CLOSED')) process.exit(1)
}

void main().catch((error) => {
    console.error(error)
    process.exit(1)
})
