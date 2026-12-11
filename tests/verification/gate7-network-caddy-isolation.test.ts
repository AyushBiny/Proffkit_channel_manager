import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VALID_UUID = "11111111-2222-4333-8444-555555555555";

function isTcpPortOpen(
  host: string,
  port: number,
  timeoutMs = 1000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate free loopback port"));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
    server.on("error", reject);
  });
}

async function waitForHealth(
  port: number,
  timeoutMs = 10_000,
): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      const body = await res.text();
      if (res.status === 200) {
        return { status: res.status, body };
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(
    `API health check on 127.0.0.1:${port} did not become ready within ${timeoutMs}ms: ${String(lastError)}`,
  );
}

function readSseKeepalive(
  port: number,
  timeoutMs = 5_000,
): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  data: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/api/v1/events`, (res) => {
      let received = "";
      const timer = setTimeout(() => {
        req.destroy();
        reject(
          new Error(`Timed out waiting for SSE keepalive. Got: ${received}`),
        );
      }, timeoutMs);

      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        received += chunk;
        if (received.includes(": keepalive\n\n")) {
          clearTimeout(timer);
          const result = {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            data: received,
          };
          req.destroy();
          resolve(result);
        }
      });

      res.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    req.on("error", reject);
  });
}

function waitForProcessOutput(
  proc: ChildProcess,
  pattern: RegExp,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Process did not emit ${pattern} within ${timeoutMs}ms. Output so far:\n${buffer}`,
        ),
      );
    }, timeoutMs);

    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      if (pattern.test(buffer)) {
        clearTimeout(timer);
        cleanup();
        resolve(buffer);
      }
    };

    const onExit = (code: number | null): void => {
      clearTimeout(timer);
      cleanup();
      reject(
        new Error(
          `Process exited prematurely with code ${code}. Output:\n${buffer}`,
        ),
      );
    };

    const cleanup = (): void => {
      proc.stdout?.off("data", onData);
      proc.stderr?.off("data", onData);
      proc.off("exit", onExit);
    };

    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("exit", onExit);
  });
}

function stopProcess(proc: ChildProcess | undefined): Promise<void> {
  if (proc === undefined || proc.exitCode !== null || proc.killed) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 3000);

    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });

    proc.kill("SIGKILL");
  });
}

describe("Gate 7: Network Bindings, Caddyfile, Next.js Config & Process Isolation", () => {
  it("docker-compose.yml binds Postgres :5432 and Redis :6379 strictly to 127.0.0.1 (zero 0.0.0.0)", () => {
    const compose = fs.readFileSync(
      path.join(REPO_ROOT, "docker-compose.yml"),
      "utf8",
    );

    expect(compose).toContain("127.0.0.1:5432:5432");
    expect(compose).toContain("127.0.0.1:6379:6379");
    expect(compose).not.toContain("0.0.0.0");
    expect(compose).not.toMatch(/^\s*-\s*["']?5432:5432["']?\s*$/m);
    expect(compose).not.toMatch(/^\s*-\s*["']?6379:6379["']?\s*$/m);
  });

  it("infra/Caddyfile configures api.proffkit.com (flush_interval -1), manage.proffkit.com, *.proffkit.com, and On-Demand TLS ask guard", () => {
    const caddy = fs.readFileSync(
      path.join(REPO_ROOT, "infra", "Caddyfile"),
      "utf8",
    );

    expect(caddy).toContain("api.proffkit.com");
    expect(caddy).toContain("/api/v1/events");
    expect(caddy).toContain("flush_interval -1");
    expect(caddy).toContain("127.0.0.1:4000");

    expect(caddy).toContain("manage.proffkit.com");
    expect(caddy).toContain("127.0.0.1:3001");

    expect(caddy).toContain("*.proffkit.com");
    expect(caddy).toContain("127.0.0.1:3000");
    expect(caddy).toContain(
      "ask http://127.0.0.1:4000/internal/caddy/allow-domain",
    );
  });

  it("Next.js apps configure strict pnpm transpilePackages and loopback :3000 / :3001 bindings", () => {
    const websiteConfig = fs.readFileSync(
      path.join(REPO_ROOT, "apps", "website", "next.config.ts"),
      "utf8",
    );
    expect(websiteConfig).toContain("@proffkit/core");
    expect(websiteConfig).toContain("@proffkit/ui");
    expect(websiteConfig).toContain("@proffkit/website-templates");

    const websitePkg = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps", "website", "package.json"),
        "utf8",
      ),
    ) as { scripts?: Record<string, string> };
    expect(websitePkg.scripts?.dev).toContain("127.0.0.1");
    expect(websitePkg.scripts?.dev).toContain("3000");

    const portalConfig = fs.readFileSync(
      path.join(REPO_ROOT, "apps", "founder-portal", "next.config.ts"),
      "utf8",
    );
    expect(portalConfig).toContain("@proffkit/core");
    expect(portalConfig).toContain("@proffkit/ui");

    const portalPkg = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps", "founder-portal", "package.json"),
        "utf8",
      ),
    ) as { scripts?: Record<string, string> };
    expect(portalPkg.scripts?.dev).toContain("127.0.0.1");
    expect(portalPkg.scripts?.dev).toContain("3001");
  });

  it("process isolation: killing standalone worker.js leaves api.js serving GET /health and live SSE on GET /api/v1/events", async () => {
    const apiPort = await getFreeLoopbackPort();
    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      APP_ENV: "development",
      NODE_ENV: "development",
      DATABASE_URL:
        "postgresql://proffkit:proffkit_dev_password@127.0.0.1:5432/proffkit",
      REDIS_URL: "redis://127.0.0.1:6379",
      JWT_SECRET: "a".repeat(32),
      ENCRYPTION_MASTER_KEY: "0123456789abcdef".repeat(4),
      CHANNEX_BASE_URL: "https://staging.channex.io",
      CHANNEX_API_KEY: "test_isolation_key",
      PROFFKIT_DEFAULT_CHANNEX_GROUP_ID: VALID_UUID,
      CHANNEX_WEBHOOK_SECRET: "channex_webhook_secret_gate7_123",
      API_HOST: "127.0.0.1",
      API_PORT: String(apiPort),
      LOG_LEVEL: "info",
    };

    const apiEntry = path.join(
      REPO_ROOT,
      "apps",
      "cloud-worker",
      "dist",
      "api.js",
    );
    const workerEntry = path.join(
      REPO_ROOT,
      "apps",
      "cloud-worker",
      "dist",
      "worker.js",
    );

    let apiProc: ChildProcess | undefined;
    let workerProc: ChildProcess | undefined;

    try {
      apiProc = spawn(process.execPath, [apiEntry], {
        cwd: path.join(REPO_ROOT, "apps", "cloud-worker"),
        env: sharedEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      workerProc = spawn(process.execPath, [workerEntry], {
        cwd: path.join(REPO_ROOT, "apps", "cloud-worker"),
        env: sharedEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const redisOpen = await isTcpPortOpen("127.0.0.1", 6379);
      const healthBefore = await waitForHealth(apiPort);
      if (redisOpen) {
        await waitForProcessOutput(
          workerProc,
          /Standalone BullMQ worker ready/i,
        );
      } else {
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(workerProc.exitCode).toBeNull();
      }
      expect(healthBefore.status).toBe(200);
      expect(JSON.parse(healthBefore.body)).toEqual({ status: "ok" });

      // Kill worker.js hard and verify it exited
      await stopProcess(workerProc);
      expect(workerProc.exitCode !== null || workerProc.killed).toBe(true);

      // Verify api.js is still completely alive and serving /health and SSE /api/v1/events
      const healthAfter = await waitForHealth(apiPort, 3000);
      expect(healthAfter.status).toBe(200);
      expect(JSON.parse(healthAfter.body)).toEqual({ status: "ok" });

      const sse = await readSseKeepalive(apiPort);
      expect(sse.statusCode).toBe(200);
      expect(String(sse.headers["content-type"])).toContain(
        "text/event-stream",
      );
      expect(String(sse.headers["x-accel-buffering"])).toBe("no");
      expect(sse.data).toContain(": keepalive\n\n");
    } finally {
      await stopProcess(workerProc);
      await stopProcess(apiProc);
    }
  });
});
