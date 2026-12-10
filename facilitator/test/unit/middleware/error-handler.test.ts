/**
 * Tests for middleware/error-handler.ts
 *
 * Verifies that client errors and unhandled errors are returned as small JSON
 * payloads that never leak stack traces, file paths, or Express's HTML page.
 */

import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { errorHandler, notFoundHandler } from "../../../src/middleware/error-handler.js";

function buildApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1kb" }));

  app.post("/verify", (req, res) => {
    res.json({ ok: true, body: req.body });
  });

  app.get("/boom", () => {
    throw new Error("database password is hunter2 at /srv/app/src/secret.ts:42");
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

describe("middleware/error-handler", () => {
  it("returns JSON 400 for malformed JSON without stack or paths", async () => {
    const res = await request(buildApp())
      .post("/verify")
      .set("Content-Type", "application/json")
      .send('{"oops"');

    expect(res.status).toBe(400);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({
      error: "Invalid request body: expected valid JSON",
      code: 400,
    });

    const raw = res.text;
    expect(raw).not.toContain("SyntaxError");
    expect(raw).not.toContain("at ");
    expect(raw).not.toContain("/node_modules/");
    expect(raw).not.toContain("<html");
  });

  it("returns JSON 400 for a non-JSON token body", async () => {
    const res = await request(buildApp())
      .post("/verify")
      .set("Content-Type", "application/json")
      .send("obviously-not-json");

    expect(res.status).toBe(400);
    expect(res.body.code).toBe(400);
    expect(res.text).not.toContain("<pre>");
  });

  it("returns JSON 413 for an oversized body", async () => {
    const res = await request(buildApp())
      .post("/verify")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ padding: "x".repeat(4096) }));

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "Request body too large", code: 413 });
  });

  it("hides internal error details behind a generic 500", async () => {
    const res = await request(buildApp()).get("/boom");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error", code: 500 });
    expect(res.text).not.toContain("hunter2");
    expect(res.text).not.toContain("/srv/app");
  });

  it("returns JSON 404 for unknown paths", async () => {
    const res = await request(buildApp()).get("/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found", code: 404 });
    expect(res.text).not.toContain("<html");
  });

  it("does not set the X-Powered-By header", async () => {
    const res = await request(buildApp()).get("/does-not-exist");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("createApp integration", () => {
  it("wires the error handler into the real application", async () => {
    const { createApp } = await import("../../../src/app.js");

    const mockShutdownManager = {
      isShutdown: () => false,
      getActiveRequestCount: () => 0,
      registerServer: () => undefined,
    };

    const mockPool = {
      getAccountCount: () => 1,
      getTotalProcessed: () => 0,
      getTotalQueueDepth: () => 0,
      getPendingPayersCount: () => 0,
      getAccountsInfo: () => [],
    };

    const app = createApp({
      shutdownManager: mockShutdownManager as any,
      requestBodyLimit: "1mb",
      rateLimitConfig: {
        enabled: false,
        verifyMax: 100,
        settleMax: 20,
        windowMs: 60000,
      } as any,
      routesDeps: {
        shutdownManager: mockShutdownManager as any,
        poolManager: {
          getPool: () => undefined,
          getEvmAccountPools: () => new Map([["base-sepolia", mockPool as any]]),
          getSvmAccountPools: () => new Map(),
          getEvmAccountCount: () => 1,
          getSvmAccountCount: () => 0,
          hasAccounts: () => true,
          getSupportedNetworks: () => [
            { humanReadable: "base-sepolia", canonical: "eip155:84532" },
          ],
          evmAccountPools: new Map(),
        } as any,
        evmAccountPools: new Map([["base-sepolia", mockPool as any]]),
        svmAccountPools: new Map(),
        evmAccountCount: 1,
        svmAccountCount: 0,
        allowedSettlementRouters: {
          "base-sepolia": ["0x32431D4511e061F1133520461B07eC42afF157D6"],
        },
        gasCost: {
          enabled: false,
          baseGasLimit: 150000,
          hookGasOverhead: { transfer: 50000, custom: 100000 },
          safetyMultiplier: 1.5,
          networkGasPrice: {},
          nativeTokenPrice: {},
          maxGasLimit: 5000000,
          hookWhitelistEnabled: false,
          allowedHooks: {},
        } as any,
        dynamicGasPrice: {
          strategy: "static",
          cacheTTL: 300,
          updateInterval: 60,
          rpcUrls: {},
        } as any,
      } as any,
    });

    const res = await request(app)
      .post("/verify")
      .set("Content-Type", "application/json")
      .send('{"oops"');

    expect(res.status).toBe(400);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.text).not.toContain("body-parser");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});
