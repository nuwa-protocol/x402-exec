/**
 * Tests for routes/verify.ts - network scoping (conformance finding #2)
 *
 * `/supported` only advertises networks that have an allowed settlement router
 * and an RPC URL. `/verify` must not validate payments for networks outside
 * that set: otherwise it becomes a verification oracle for networks the
 * facilitator will never settle on (and would hit their RPC endpoints).
 */

import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { createVerifyRoutes } from "../../../src/routes/verify.js";
import {
  createMockPaymentPayload,
  createMockSettlementRouterPaymentRequirements,
} from "../../utils/fixtures.js";

const ALLOWED_ROUTER = "0x32431D4511e061F1133520461B07eC42afF157D6";
const MISSING_ROUTER = "0x000000000000000000000000000000000000dEaD";
// NOTE: the shared fixture ships a 41-char (invalid) receiver address; use a valid 42-char one.
const VALID_PAYEE = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

/**
 * Builds a minimal express app wired to the verify routes.
 *
 * @param allowedRouters - Router whitelist per network
 * @param rpcUrls - RPC URL per network
 * @returns Express application
 */
function buildApp(allowedRouters: Record<string, string[]>, rpcUrls: Record<string, string>) {
  const app = express();
  app.use(express.json());
  const noopLimiter = (_req: any, _res: any, next: any) => next();
  app.use(
    createVerifyRoutes(
      {
        poolManager: { getPool: () => undefined } as any,
        allowedRouters,
        rpcUrls,
      },
      noopLimiter,
    ),
  );
  return app;
}

/**
 * Builds a valid-shaped verification request whose settlement router is not whitelisted.
 *
 * @param network - Target CAIP-2 network
 * @returns Payment requirements for settlement-router mode
 */
function unwhitelistedRouterRequest(network: string) {
  const base = createMockSettlementRouterPaymentRequirements({ network }) as any;
  return {
    ...base,
    payTo: VALID_PAYEE,
    amount: base.maxAmountRequired ?? "1000000",
    extra: {
      ...(base.extra ?? {}),
      settlementRouter: MISSING_ROUTER,
      hook: "0x0000000000000000000000000000000000000000",
      hookData: "0x",
      payTo: VALID_PAYEE,
      facilitatorFee: "0",
      salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
    },
  } as any;
}

describe("routes/verify - network scoping", () => {
  it("rejects a settlement router on a network that is not operable", async () => {
    // eip155:8453 (Base mainnet) is known to @x402x/extensions but has no allowed router
    const app = buildApp(
      { "eip155:84532": [ALLOWED_ROUTER] },
      { "eip155:84532": "https://rpc.base-sepolia.invalid" },
    );

    const response = await request(app)
      .post("/verify")
      .send({
        paymentPayload: createMockPaymentPayload({ network: "eip155:8453" }),
        paymentRequirements: unwhitelistedRouterRequest("eip155:8453"),
      });

    expect(response.status).toBe(200);
    expect(response.body.isValid).toBe(false);
    expect(String(response.body.invalidReason)).toMatch(/not allowed for network|router/i);
  });

  it("rejects a whitelisted router on a network that has no RPC URL", async () => {
    // Same router is whitelisted on the operable network only; the target
    // network has no router entry and no RPC, so it must not be verifiable.
    const app = buildApp({ "eip155:84532": [ALLOWED_ROUTER] }, {});

    const response = await request(app)
      .post("/verify")
      .send({
        paymentPayload: createMockPaymentPayload({ network: "eip155:56" }),
        paymentRequirements: unwhitelistedRouterRequest("eip155:56"),
      });

    expect(response.status).toBe(200);
    expect(response.body.isValid).toBe(false);
    expect(String(response.body.invalidReason).length).toBeGreaterThan(0);
  });
});
