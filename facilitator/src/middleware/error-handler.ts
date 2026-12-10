/**
 * Error Handler Middleware
 *
 * Centralized Express error handler registered after all routes.
 *
 * Without this middleware, errors thrown by upstream middleware (most notably
 * `express.json()` on malformed request bodies) fall through to Express's
 * default error handler, which responds with a full HTML error page containing
 * the stack trace and server-side absolute file paths.
 *
 * This handler:
 * - maps body-parser client errors to a small JSON `4xx` response,
 * - collapses everything else into a generic JSON `500` response,
 * - never leaks stack traces, file paths, or internal error details to clients,
 * - still logs the full error server-side.
 */

import type { ErrorRequestHandler, NextFunction, Request, Response } from "express";
import { getLogger } from "../telemetry.js";

const logger = getLogger();

interface BodyParserError extends Error {
  type?: string;
  status?: number;
  statusCode?: number;
  expose?: boolean;
}

/**
 * Map a client (4xx) error to a stable public message.
 *
 * Only messages we author ourselves are returned; anything taken from the
 * error object is limited to `err.type` / `err.status`, which are structured
 * fields set by body-parser rather than free-form internals.
 *
 * @param err - The client error raised by upstream middleware
 * @returns A short, non-sensitive message safe to return to clients
 */
function publicMessageForClientError(err: BodyParserError): string {
  switch (err.type) {
    case "entity.parse.failed":
      return "Invalid request body: expected valid JSON";
    case "entity.too.large":
      return "Request body too large";
    case "encoding.unsupported":
      return "Unsupported content encoding";
    case "request.aborted":
      return "Request aborted";
    case "charset.unsupported":
      return "Unsupported charset";
    default:
      return "Invalid request";
  }
}

/**
 * Resolve the HTTP status to return for a client error.
 *
 * @param err - The client error raised by upstream middleware
 * @returns A sanitized 4xx status code, defaulting to 400
 */
function clientStatus(err: BodyParserError): number {
  const status = err.status ?? err.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return status;
  }
  return 400;
}

/**
 * Is this error a well-formed client error we are willing to echo as 4xx?
 *
 * body-parser marks these with `type`/`status` and `expose === true`.
 *
 * @param err - The error to classify
 * @returns true when the error carries a valid 4xx status
 */
function isClientError(err: BodyParserError): boolean {
  const status = err.status ?? err.statusCode;
  return (
    err.expose === true ||
    (typeof err.type === "string" && err.status !== undefined) ||
    (typeof status === "number" && status >= 400 && status < 500)
  );
}

/**
 * Express error handler (4-arg signature).
 *
 * Registered last, after all routes, so it catches both route errors and
 * errors raised by earlier middleware.
 *
 * @param err - The error passed by Express
 * @param req - The originating request
 * @param res - The response being built
 * @param next - Express continuation, used when headers are already sent
 */
export const errorHandler: ErrorRequestHandler = (
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  // Headers already flushed: nothing safe to send, delegate to Express.
  if (res.headersSent) {
    next(err);
    return;
  }

  const error = (err instanceof Error ? err : new Error(String(err))) as BodyParserError;

  const method = req.method;
  const path = req.originalUrl || req.url;
  const clientError = isClientError(error);
  const status = clientError ? clientStatus(error) : 500;

  logger.error(
    {
      method,
      path,
      status,
      errorType: error.type,
      errorName: error.name,
      errorMessage: error.message,
      stack: error.stack,
    },
    "Unhandled request error",
  );

  if (clientError) {
    res.status(status).json({
      error: publicMessageForClientError(error),
      code: status,
    });
    return;
  }

  res.status(500).json({
    error: "Internal server error",
    code: 500,
  });
};

/**
 * 404 handler for unmatched routes.
 *
 * Registered after all routes but before the error handler, so unknown paths
 * return JSON instead of Express's default HTML page.
 *
 * @param req - The unmatched request
 * @param res - The response being built
 */
export const notFoundHandler = (req: Request, res: Response): void => {
  res.status(404).json({
    error: "Not found",
    code: 404,
  });
};

export default errorHandler;
