import type { Request, Response, NextFunction } from "express";
import type { PaymentRequirements, SettleResponse } from "@x402/core/types";
import type { PaymentPayload } from "@x402/core/types";
import { getLogger } from "../telemetry.js";
import { recordHook, recordTransaction } from "../lib/supabase.js";

const logger = getLogger();

/**
 * Whether a body is a settlement response rather than a plain error object.
 *
 * @param body - Response body about to be serialized
 * @returns true when the body already carries `success`
 */
function isSettleResponseBody(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Object.prototype.hasOwnProperty.call(body, "success")
  );
}

/**
 * Rewrite a non-settle error body into the settle response shape.
 *
 * Upstream middleware (hook validation, fee validation, rate limiting) and
 * request validation reject some requests with a plain `{ error, message }`
 * payload. Clients of `/settle` must be able to rely on a single response
 * shape, and error text must not leak internals, so those bodies are collapsed
 * into `{ success: false, ... , errorReason }` with a stable reason code.
 *
 * @param body - The original error body
 * @param status - HTTP status being answered with
 * @param network - Network echoed from the request body
 * @returns The public settle response body
 */
function toSettleErrorBody(
  body: unknown,
  status: number,
  network: string,
): Record<string, unknown> {
  let reason = "settlement_failed";
  if (status === 429) {
    reason = "rate_limited";
  } else if (status === 503) {
    reason = "settlement_service_unavailable";
  } else if (status >= 400 && status < 500) {
    reason = "invalid_request";
  }

  // Keep only the response-shape fields; `message` and `error` text are dropped.
  const existing = body as Record<string, unknown> | null;
  const errorReason =
    typeof existing?.errorReason === "string" && existing.errorReason
      ? existing.errorReason
      : reason;

  return {
    success: false,
    transaction: "",
    network,
    payer: "",
    errorReason,
  };
}

/**
 * Creates a middleware to log transaction details after settlement.
 * It inspects the response body of the POST /settle endpoint.
 */
export function createTransactionRecordMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path !== "/settle" || req.method !== "POST") {
      return next();
    }

    const originalJson = res.json;

    res.json = function (body) {
      try {
        const paymentRequirements: PaymentRequirements | undefined = req.body?.paymentRequirements;
        const paymentPayload: PaymentPayload | undefined = req.body?.paymentPayload;

        // Keep a single response shape for /settle, including middleware
        // rejections and body-parser errors raised before the route runs.
        if (!isSettleResponseBody(body)) {
          const network =
            typeof paymentRequirements?.network === "string" ? paymentRequirements.network : "";
          body = toSettleErrorBody(body, res.statusCode, network);
        }

        const settleResponse: SettleResponse = body;

        if (paymentRequirements && settleResponse?.transaction) {
          const { transaction } = settleResponse;
          logger.info(
            {
              transaction,
            },
            "Transaction information captured",
          );

          recodeTransaction(paymentRequirements, settleResponse, paymentPayload).catch((error) => {
            logger.error({ error, transaction }, "Failed to record transaction (unhandled)");
          });
        }
      } catch (error) {
        logger.error({ error }, "Failed to log transaction from response");
      }

      // Rate limiting and overload keep retry semantics, expressed as headers
      // instead of being embedded in the response body.
      if (res.statusCode === 429 || res.statusCode === 503) {
        res.setHeader("Retry-After", res.statusCode === 429 ? "10" : "60");
      }

      return originalJson.call(this, body);
    };

    next();
  };
}

export async function recodeTransaction(
  paymentRequirements: PaymentRequirements,
  settleResponse: SettleResponse,
  paymentPayload?: PaymentPayload,
) {
  const { transaction } = settleResponse;

  try {
    const error = await recordHook(paymentRequirements, settleResponse, paymentPayload);
    if (error) {
      throw error;
    }
    const error1 = await recordTransaction(paymentRequirements, settleResponse, paymentPayload);
    if (error1) {
      throw error1;
    }
  } catch (error) {
    logger.error({ error, transaction }, "Failed to upsert hook stats");
  }
}
