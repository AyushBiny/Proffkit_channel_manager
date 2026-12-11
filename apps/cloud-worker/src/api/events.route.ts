import type { FastifyInstance } from "fastify";

export const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 25_000 as const;

export interface EventsRouteOptions {
  keepaliveIntervalMs?: number;
}

/**
 * Registers `GET /api/v1/events` Server-Sent Events stream with 25-second
 * `: keepalive\n\n` pings, `x-request-id` correlation, and clean timer teardown.
 */
export function registerEventsRoute(
  app: FastifyInstance,
  options: EventsRouteOptions = {},
): void {
  const keepaliveIntervalMs =
    options.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS;
  const activeClosers = new Set<() => void>();

  app.addHook("onClose", async () => {
    for (const closeStream of activeClosers) {
      closeStream();
    }
    activeClosers.clear();
  });

  app.get("/api/v1/events", (request, reply) => {
    reply.hijack();

    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "x-request-id": request.id,
    });
    res.flushHeaders();

    if (!res.writableEnded && !res.destroyed) {
      res.write(": keepalive\n\n");
    }

    let cleanedUp = false;

    const timer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(": keepalive\n\n");
    }, keepaliveIntervalMs);

    const cleanup = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      clearInterval(timer);
      activeClosers.delete(forceClose);
    };

    const forceClose = (): void => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    activeClosers.add(forceClose);
    request.raw.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  });
}
