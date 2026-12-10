/**
 * Operable Network Resolution
 *
 * The facilitator is configured with a broad list of networks supported by the
 * x402x extensions package (see `parseNetworkConfig`). However, most of them
 * are not actually operable: without an allowed settlement router and an RPC
 * URL the facilitator can neither settle payments on them nor estimate gas.
 *
 * Creating background clients (gas price updater, account pools, token price
 * updater) for these networks causes outbound RPC traffic to networks that
 * `/supported` does not advertise. That is surprising to operators and to
 * clients that guard on `/supported`.
 *
 * This module narrows the configured network list down to the subset that has
 * both an allowed router and an RPC URL, so background work only touches
 * networks the facilitator will actually settle on.
 */

import { hasNetworkConfig } from "./network-id.js";
import { getLogger } from "./telemetry.js";

const logger = getLogger();

/**
 * Resolve the subset of configured networks that are actually operable.
 *
 * A network is operable when:
 * - it has at least one allowed settlement router (v2 router whitelist), AND
 * - it has an RPC URL configured (needed for gas price / chain queries).
 *
 * @param configuredNetworks - All networks supported by @x402x/extensions
 * @param allowedRouters - Map of router ID -> chain IDs (v2 router whitelist)
 * @param rpcUrls - Map of network -> RPC URL
 * @returns Operable network list (original ordering preserved)
 */
export function resolveOperableNetworks(
  configuredNetworks: string[],
  allowedRouters: Record<string, string[]> | undefined,
  rpcUrls: Record<string, string> = {},
): string[] {
  if (!allowedRouters || Object.keys(allowedRouters).length === 0) {
    // No router whitelist configured: nothing is operable, and we must not
    // initiate background RPC traffic to arbitrary configured networks.
    logger.warn(
      "No allowed settlement routers configured - no networks are operable. " +
        "Set FACILITATOR_V2_ALLOWED_ROUTERS to enable network settlement.",
    );
    return [];
  }

  const operable: string[] = [];
  const skipped: string[] = [];

  for (const network of configuredNetworks) {
    if (!hasNetworkConfig(allowedRouters, network)) {
      skipped.push(network);
      continue;
    }
    if (!hasNetworkConfig(rpcUrls, network)) {
      skipped.push(network);
      continue;
    }
    operable.push(network);
  }

  logger.info(
    {
      configured: configuredNetworks.length,
      operable: operable.length,
      operableNetworks: operable,
      skippedCount: skipped.length,
    },
    "Resolved operable networks (allowed router + RPC configured)",
  );

  return operable;
}
