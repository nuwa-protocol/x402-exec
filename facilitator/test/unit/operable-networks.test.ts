/**
 * Tests for operable-networks.ts
 *
 * Verifies that background work (gas price updater, token price updater,
 * account pools) is restricted to networks that the facilitator can actually
 * settle on: a network needs both an allowed settlement router and an RPC URL.
 */

import { describe, it, expect } from "vitest";
import { resolveOperableNetworks } from "../../src/operable-networks.js";

const ROUTER = "0x1234567890123456789012345678901234567890";

describe("resolveOperableNetworks", () => {
  it("keeps networks that have both an allowed router and an RPC URL", () => {
    const result = resolveOperableNetworks(
      ["eip155:84532", "eip155:56"],
      { "eip155:84532": [ROUTER], "eip155:56": [ROUTER] },
      {
        "eip155:84532": "https://rpc.base-sepolia.example",
        "eip155:56": "https://rpc.bsc.example",
      },
    );

    expect(result).toEqual(["eip155:84532", "eip155:56"]);
  });

  it("drops networks without an allowed router", () => {
    // eip155:8453 is a configured @x402x/extensions network but has no router
    const result = resolveOperableNetworks(
      ["eip155:84532", "eip155:8453"],
      { "eip155:84532": [ROUTER] },
      {
        "eip155:84532": "https://rpc.base-sepolia.example",
        "eip155:8453": "https://rpc.base.example",
      },
    );

    expect(result).toEqual(["eip155:84532"]);
  });

  it("drops networks without an RPC URL", () => {
    const result = resolveOperableNetworks(
      ["eip155:84532", "eip155:56"],
      { "eip155:84532": [ROUTER], "eip155:56": [ROUTER] },
      { "eip155:84532": "https://rpc.base-sepolia.example" },
    );

    expect(result).toEqual(["eip155:84532"]);
  });

  it("returns an empty list when no router whitelist is configured", () => {
    expect(
      resolveOperableNetworks(["eip155:84532"], undefined, { "eip155:84532": "https://rpc" }),
    ).toEqual([]);
    expect(
      resolveOperableNetworks(["eip155:84532"], {}, { "eip155:84532": "https://rpc" }),
    ).toEqual([]);
  });

  it("matches v1 aliases against canonical CAIP-2 config keys", () => {
    const result = resolveOperableNetworks(
      ["base-sepolia"],
      { "eip155:84532": [ROUTER] },
      { "eip155:84532": "https://rpc.base-sepolia.example" },
    );

    expect(result).toEqual(["base-sepolia"]);
  });

  it("preserves the configured ordering", () => {
    const result = resolveOperableNetworks(
      ["eip155:56", "eip155:84532"],
      { "eip155:84532": [ROUTER], "eip155:56": [ROUTER] },
      { "eip155:84532": "https://a", "eip155:56": "https://b" },
    );

    expect(result).toEqual(["eip155:56", "eip155:84532"]);
  });
});
