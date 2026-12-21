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
//   POST /local/status/ack   the flagged report with this `reportSeq` has been forwarded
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

/**
 * POST /local/relay-token. The token must be for the session, role and key fingerprint of this
 * tunnel, unexpired, and not expire before the one it replaces (409 otherwise). Once the relay has refused
 * the held token the last rule is dropped; a token the relay has refused is not taken again.
 */
export const RelayTokenDeliverySchema = z.object({ relayToken: z.string().min(1).max(8192) })
export type RelayTokenDelivery = z.infer<typeof RelayTokenDeliverySchema>

export const RelayTokenDeliveryResponseSchema = z.object({ relayTokenExpiresAt: z.iso.datetime() })
export type RelayTokenDeliveryResponse = z.infer<typeof RelayTokenDeliveryResponseSchema>

/**
 * GET /local/status. Strict, like the report it carries: nothing here can hold payload content.
 * `report.reason` other than `interval` means "forward this one now". It comes with a `reportSeq`
 * and is offered again on every read, with current counters, until that number is acknowledged on
 * POST /local/status/ack. `terminal` and `shutdown` are final: they stay, and acknowledging one is
 * what lets the tunnel exit. A read alone does not, so acknowledge only what has been forwarded.
 */
export const LocalStatusResponseSchema = z.strictObject({
    state: z.enum(STATES),
    /** Absent until the tunnel is configured. */
    report: StatusReportSchema.optional(),
    /** Present while `report.reason` is flagged; the number to acknowledge once it is forwarded. */
    reportSeq: z.int().positive().optional(),
    /**
     * The attention flag (v2 §17.4 b): the tunnel cannot proceed until it is handed the peer's key.
     * Normally 1 before the first key and last + 1 after a peer restart, but the number is a hint:
     * generations are unsigned, so offer whatever the directory serves that the tunnel does not
     * hold (`report.peerGeneration`) and let the tunnel decide.
     */
    awaitingPeerGeneration: z.int().positive().optional(),
    /** Expiry of the relay token the tunnel currently holds, so a restarted Setup App knows when to refresh. */
    relayTokenExpiresAt: z.iso.datetime().optional(),
    /** Present when the relay refused the held token: deliver a fresh one now, whatever its expiry says. */
    relayTokenRefused: z.literal(true).optional(),
})
export type LocalStatusResponse = z.infer<typeof LocalStatusResponseSchema>

/** POST /local/status/ack. Idempotent; an older or unknown number changes nothing. */
export const StatusAckSchema = z.object({ reportSeq: z.int().positive() })
export type StatusAck = z.infer<typeof StatusAckSchema>

/**
 * 200. `acknowledged` is false when the number is not that of the report now on offer, or when cap
 * spend has moved past a `shutdown` report: read status again and forward what it offers. Stop
 * serving the tunnel only once a final report's acknowledgement answers true.
 */
export const StatusAckResponseSchema = z.object({ state: z.enum(STATES), acknowledged: z.boolean() })
export type StatusAckResponse = z.infer<typeof StatusAckResponseSchema>
