/**
 * Settle Routes
 *
 * Provides settlement endpoints for x402 payments:
 * - GET /settle: Endpoint information
 * - POST /settle: Settle payment (v2-only)
 *
 * v1 is deprecated - only x402Version=2 is supported.
 * Routes requests to v2 implementation using @x402x/facilitator-sdk with SettlementRouter.
 */

import { Router, Request, Response } from "express";
import type { RateLimitRequestHandler } from "express-rate-limit";
import type { PaymentRequirements, PaymentPayload } from "@x402/core/types";
import type { X402Config } from "../config.js";
import { validateBasicStructure, validateX402Version } from "./validation.js";
import { getLogger, recordMetric, recordHistogram } from "../telemetry.js";
import type { PoolManager } from "../pool-manager.js";
import type { RequestHandler } from "express";
import type { BalanceChecker } from "../balance-check.js";
import type { GasCostConfig } from "../gas-cost.js";
import type { DynamicGasPriceConfig } from "../dynamic-gas-price.js";
import type { GasEstimationConfig } from "../gas-estimation/index.js";
import { DuplicatePayerError, QueueOverloadError } from "../errors.js";
import {
  createRouterSettlementService,
  type SettleRequest,
  type RouterSettlementServiceDependencies,
} from "../router-settlement-service.js";

const logger = getLogger();

/**
 * Dependencies required by settle routes
 * v2-only - v1 has been deprecated
 */
export interface SettleRouteDependencies {
  poolManager: PoolManager;
  allowedSettlementRouters: Record<string, string[]>;
  x402Config?: X402Config;
  gasCost?: GasCostConfig; // Gas cost config for fee validation and dynamic gas limit
  dynamicGasPrice?: DynamicGasPriceConfig; // Dynamic gas price config for gas limit calculation
  balanceChecker?: BalanceChecker;
  gasEstimation?: GasEstimationConfig; // Gas estimation config for pre-validation
  /** RPC URLs per network (network name -> RPC URL) */
  rpcUrls?: Record<string, string>;
  /** Allowed routers per network (CAIP-2 network IDs) */
  allowedRouters?: Record<string, string[]>;
}

/**
 * Stable, client-facing settlement failure reason.
 *
 * `POST /settle` NEVER answers with an ad-hoc error object: every failure is
 * reported as a normal `SettleResponse` (`success: false` + `errorReason`).
 * The reason is drawn from this fixed vocabulary so that internal details —
 * facilitator account addresses, payer/settlement parameters, raw viem or RPC
 * messages, stack traces — can never reach the client.
 */
export type PublicSettleErrorReason =
  | "invalid_request"
  | "version_not_supported"
  | "invalid_network"
  | "invalid_settlement_router"
  | "settlement_service_unavailable"
  | "rate_limited"
  | "settlement_failed";

/** HTTP status that accompanies each public settle failure reason. */
const SETTLE_ERROR_STATUS: Record<PublicSettleErrorReason, number> = {
  invalid_request: 400,
  version_not_supported: 400,
  invalid_network: 400,
  invalid_settlement_router: 400,
  settlement_service_unavailable: 503,
  rate_limited: 429,
  settlement_failed: 500,
};

/**
 * Build a `SettleResponse`-shaped failure body.
 *
 * Only whitelisted fields are echoed back; `network` is taken from the request
 * body (a client-supplied value, not facilitator state) and `payer` is only
 * included when it was already known and safe to return.
 *
 * @param req - The originating request, used to echo `network`
 * @param reason - Stable public failure reason
 * @param payer - Optional payer address already derived from the request
 * @returns SettleResponse-compatible body with `success: false`
 */
function settleErrorBody(
  req: Request,
  reason: PublicSettleErrorReason,
  payer?: string,
): Record<string, unknown> {
  const network =
    typeof req.body?.paymentRequirements?.network === "string"
      ? req.body.paymentRequirements.network
      : "";

  return {
    success: false,
    transaction: "",
    network,
    payer: payer ?? "",
    errorReason: reason,
  };
}

/**
 * Map a thrown error onto a stable public settle failure reason.
 *
 * Classification only inspects the error *type* / *name* and a few structural
 * markers. Messages are never returned to the client: some of them embed the
 * full viem error (including the facilitator account address and the payment's
 * settlement parameters).
 *
 * @param error - The error thrown while handling `/settle`
 * @returns The public reason and HTTP status to answer with
 */
function classifySettleError(error: unknown): {
  reason: PublicSettleErrorReason;
  status: number;
} {
  const decide = (reason: PublicSettleErrorReason) => ({
    reason,
    status: SETTLE_ERROR_STATUS[reason],
  });

  if (error instanceof DuplicatePayerError) {
    return { reason: "rate_limited", status: 429 };
  }
  if (error instanceof QueueOverloadError) {
    return { reason: "settlement_service_unavailable", status: 503 };
  }

  if (!(error instanceof Error)) {
    return decide("settlement_failed");
  }

  switch (error.name) {
    case "ZodError":
    case "ValidationError":
      return decide("invalid_request");
  }

  // The message is inspected for a couple of structural markers only; it is
  // never echoed back. Provider text (viem / RPC) can embed the facilitator
  // account address and the payment's settlement parameters.
  const message = error.message.toLowerCase();
  if (message.includes("network")) {
    return decide("invalid_network");
  }
  if (message.includes("version") && message.includes("not supported")) {
    return decide("version_not_supported");
  }
  if (message.includes("settlement router") || message.includes("whitelist")) {
    return decide("invalid_settlement_router");
  }
  if (message.includes("account pool") || message.includes("no account")) {
    return decide("settlement_service_unavailable");
  }

  // Everything else — a replayed/used settlement authorization, provider or RPC
  // errors, anything unexpected — is a generic settlement failure. Provider
  // text is never mapped to a specific client-visible reason and never echoed.
  return decide("settlement_failed");
}

/**
 * Create settle routes
 *
 * @param deps - Dependencies for settle routes
 * @param rateLimiter - Rate limiting middleware
 * @param hookValidation - Hook whitelist validation middleware
 * @param feeValidation - Fee validation middleware
 * @param service - Shared Router Settlement Service (optional, will create new if not provided)
 * @returns Express Router with settle endpoints
 */
export function createSettleRoutes(
  deps: SettleRouteDependencies,
  rateLimiter: RateLimitRequestHandler,
  hookValidation?: RequestHandler,
  feeValidation?: RequestHandler,
  service?: ReturnType<typeof createRouterSettlementService>,
): Router {
  const router = Router();

  // Use provided service or create new one
  const routerSettlementService =
    service ||
    createRouterSettlementService(
      {
        poolManager: deps.poolManager,
        x402Config: deps.x402Config,
        balanceChecker: deps.balanceChecker,
        allowedSettlementRouters: deps.allowedSettlementRouters,
      },
      {
        allowedRouters: deps.allowedRouters,
        rpcUrls: deps.rpcUrls,
      },
    );

  /**
   * GET /settle - Returns info about the settle endpoint
   */
  router.get("/settle", (req: Request, res: Response) => {
    res.json({
      endpoint: "/settle",
      description: "POST to settle x402 payments (v2-only)",
      supportedVersions: [2],
      versionDetection: "x402Version is optional (defaults to 2 for backward compatibility)",
      supportedModes: ["v2_router"],
      deprecationNotice: "v1 is deprecated - please use x402Version=2",
      backwardCompatibility: "If x402Version is not provided, defaults to 2",
      body: {
        paymentPayload: "PaymentPayload (with x402Version=2)",
        paymentRequirements: "PaymentRequirements",
        x402Version: "number (optional, defaults to 2, must be 2 if provided)",
      },
    });
  });

  /**
   * POST /settle - Settle x402 payment (v2-only)
   */
  const middlewares: Array<RequestHandler | RateLimitRequestHandler> = [rateLimiter];
  if (hookValidation) middlewares.push(hookValidation);
  if (feeValidation) middlewares.push(feeValidation);

  router.post("/settle", ...(middlewares as any), async (req: Request, res: Response) => {
    try {
      const body: SettleRequest = req.body;

      // Basic structure validation - let RouterSettlementService handle detailed validation
      const paymentRequirements = validateBasicStructure(
        body.paymentRequirements,
        "paymentRequirements",
      ) as PaymentRequirements;
      const paymentPayload = validateBasicStructure(
        body.paymentPayload,
        "paymentPayload",
      ) as PaymentPayload;

      // Extract x402Version with backward compatibility
      // Priority: body.x402Version > paymentPayload.x402Version > default to 2
      let x402Version = body.x402Version ?? (paymentPayload as any).x402Version;

      if (x402Version == null) {
        // No version provided anywhere: use default v2 (v1 is deprecated)
        x402Version = 2;
      } else {
        // Version was explicitly provided: validate it
        validateX402Version(x402Version);
      }

      // Route to appropriate implementation based on version
      const result = await routerSettlementService.settle({
        paymentPayload,
        paymentRequirements,
        x402Version,
      });

      res.json(result);
    } catch (error) {
      logger.error({ error }, "Settle error");

      // Every settle failure is answered with the settle response shape
      // (`success: false` + stable `errorReason`). Raw error text is never
      // returned: it can embed the facilitator account address and the
      // payment's settlement parameters.
      const { reason, status } = classifySettleError(error);
      res.status(status).json(settleErrorBody(req, reason));
    }
  });

  return router;
}
