import { z } from 'zod'
import { STATES } from '@/lib/lifecycle'
import { PeerKeyResponseSchema, StatusReportSchema } from '@/schemas/bma'

// The brokered half of the provisioning API (v2 §17, adopted 2026-11-03). The tunnel's only egress
// is the relay, so after POST /local/configure the Setup App keeps serving it over three routes,
// all under the provisioning bearer (FUSION_PROVISION_TOKEN; threat model C18):
//
//   POST /local/peer-key     the peer's signed key blob from the directory (first delivery, and again
//                            after a peer restart)
//   POST /local/relay-token  a replacement relay token, ahead of the current one's expiry
//   GET  /local/status       the content-free status report to forward to the Management App, plus
//                            what the tunnel needs from the Setup App next
//
// The tunnel trusts none of it for authenticity: a blob is verified against the pinned peer-org key
// whatever carried it, and a token is only ever presented to the relay, which verifies it.

/** POST /local/peer-key — the directory's PeerKeyResponse, unmodified. */
export const PeerKeyDeliverySchema = PeerKeyResponseSchema
export type PeerKeyDelivery = z.infer<typeof PeerKeyDeliverySchema>

/** 200. `accepted` is false when this exact blob was already delivered (the call is idempotent). */
export const PeerKeyDeliveryResponseSchema = z.object({
    state: z.enum(STATES),
    accepted: z.boolean(),
    generation: z.int().positive(),
})
export type PeerKeyDeliveryResponse = z.infer<typeof PeerKeyDeliveryResponseSchema>

/** POST /local/relay-token. The token must be for the session and role this tunnel was configured with. */
export const RelayTokenDeliverySchema = z.object({ relayToken: z.string().min(1).max(8192) })
export type RelayTokenDelivery = z.infer<typeof RelayTokenDeliverySchema>

export const RelayTokenDeliveryResponseSchema = z.object({ relayTokenExpiresAt: z.iso.datetime() })
export type RelayTokenDeliveryResponse = z.infer<typeof RelayTokenDeliveryResponseSchema>

/**
 * GET /local/status. Strict, like the report it carries: nothing here can hold payload content.
 * `report.reason` other than `interval` means "forward this one now": reading it clears the flag,
 * except `terminal`, which stays.
 */
export const LocalStatusResponseSchema = z.strictObject({
    state: z.enum(STATES),
    /** Absent until the tunnel is configured. */
    report: StatusReportSchema.optional(),
    /**
     * The attention flag (v2 §17.4 b): the tunnel cannot proceed until it is handed the peer's key
     * at this directory generation or newer. 1 before the first key; last + 1 after a peer restart.
     */
    awaitingPeerGeneration: z.int().positive().optional(),
    /** Expiry of the relay token the tunnel currently holds, so a restarted Setup App knows when to refresh. */
    relayTokenExpiresAt: z.iso.datetime().optional(),
})
export type LocalStatusResponse = z.infer<typeof LocalStatusResponseSchema>
