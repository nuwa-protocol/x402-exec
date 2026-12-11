/**
 * Tests for the published CLI entry point.
 *
 * `package.json` declares `bin.x402-facilitator` -> `dist/index.js`, so the
 * compiled entry point must start with a `#!` line. Without it, the
 * `node_modules/.bin` shim and `npx` fail with "/bin: Permission denied".
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..", "..");

describe("CLI entry point", () => {
  it("declares the bin entry that npm links for the package", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      bin?: Record<string, string>;
    };
    expect(pkg.bin?.["x402-facilitator"]).toBe("dist/index.js");
  });

  it("keeps the shebang on the compiled entry point", () => {
    const source = readFileSync(join(packageRoot, "src", "index.ts"), "utf8");
    expect(source.split("\n")[0]).toBe("#!/usr/bin/env node");
  });

  it("emits the shebang into dist/index.js when a build is present", () => {
    let compiled: string;
    try {
      compiled = readFileSync(join(packageRoot, "dist", "index.js"), "utf8");
    } catch {
      // dist/ is gitignored; the build step (prepublishOnly) covers this path.
      return;
    }
    expect(compiled.split("\n")[0]).toBe("#!/usr/bin/env node");
  });
});
