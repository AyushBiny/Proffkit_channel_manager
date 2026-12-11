import { Writable } from "node:stream";
import {
  CHANNEX_MASKED_PII,
  CHANNEX_PAGE_LIMIT,
  ChannexAuthHaltedError,
  ChannexNonRetryableError,
  ChannexRateLimitError,
  ChannexReprovisionRequiredError,
  ChannexTransientError,
} from "@proffkit/channex-client";
import { type Job, UnrecoverableError } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { createStandaloneLogger } from "../src/logger.js";
import {
  ARI_SYNC_DEFAULT_JOB_OPTIONS,
  ARI_SYNC_MAX_ATTEMPTS,
  ARI_SYNC_QUEUE_NAME,
  type AriSyncJobData,
  type AriSyncJobResult,
  computeAriExponentialBackoffMs,
  computeRateLimitDelayMs,
  createAriSyncProcessor,
  validateSinglePropertyAriJob,
} from "../src/workers/ari-sync.worker.js";
import {
  assertAllowedBookingFeedPath,
  BOOKING_FEED_PATH,
  BOOKING_INGEST_QUEUE_NAME,
  type BookingFeedHttpClient,
  type BookingIngestStore,
  type BookingIngestTx,
  buildGlobalBookingFeedPath,
  createBookingIngestProcessor,
  FORBIDDEN_CHANNEX_FEED_PATHS,
  type GuestPiiFields,
  ingestBookingRevisionsFeed,
  type PersistedBookingRevision,
} from "../src/workers/booking-ingest.worker.js";

function makeAriJob(
  data: AriSyncJobData | Record<string, unknown>,
  name = "ari-avail-sync",
): Job<AriSyncJobData, AriSyncJobResult> {
  return {
    id: "job-1",
    name,
    data,
  } as unknown as Job<AriSyncJobData, AriSyncJobResult>;
}

describe("ari-sync.worker.ts", () => {
  it("exposes strict 5x exponential backoff (2s -> 4s -> 8s -> 16s -> 32s) and (retryAfter + 1) * 1000 delay", () => {
    expect(ARI_SYNC_QUEUE_NAME).toBe("channex-ari-sync");
    expect(ARI_SYNC_MAX_ATTEMPTS).toBe(5);
    expect(ARI_SYNC_DEFAULT_JOB_OPTIONS.attempts).toBe(5);

    expect(computeAriExponentialBackoffMs(1)).toBe(2_000);
    expect(computeAriExponentialBackoffMs(2)).toBe(4_000);
    expect(computeAriExponentialBackoffMs(3)).toBe(8_000);
    expect(computeAriExponentialBackoffMs(4)).toBe(16_000);
    expect(computeAriExponentialBackoffMs(5)).toBe(32_000);
    expect(computeAriExponentialBackoffMs(6)).toBe(32_000);

    expect(computeRateLimitDelayMs(0)).toBe(1_000);
    expect(computeRateLimitDelayMs(12)).toBe(13_000);
    expect(computeRateLimitDelayMs(59)).toBe(60_000);
  });

  it("rejects multi-property batches and mismatched property_id with UnrecoverableError (0 fetches, 0 retries)", async () => {
    const pushAri = vi.fn(async () => ({ ok: true }));
    const processor = createAriSyncProcessor({ pushAri });

    const twoPropertyPayload = {
      channex_property_id: "chx-prop-1",
      hotel_id: "hotel-uuid-1",
      bucket: "avail" as const,
      values: [
        { property_id: "chx-prop-1", date: "2026-06-01", availability: 5 },
        { property_id: "chx-prop-2", date: "2026-06-01", availability: 3 },
      ],
    };

    expect(() => validateSinglePropertyAriJob(twoPropertyPayload)).toThrow(
      UnrecoverableError,
    );
    await expect(
      processor(makeAriJob(twoPropertyPayload)),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    const mismatchedPayload = {
      channex_property_id: "chx-prop-1",
      hotel_id: "hotel-uuid-1",
      bucket: "restr" as const,
      values: [{ property_id: "chx-prop-999", date: "2026-06-01", rate: 100 }],
    };

    await expect(
      processor(makeAriJob(mismatchedPayload)),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(pushAri).not.toHaveBeenCalled();
  });

  it("requeues 429 ChannexRateLimitError as 0%-CPU delayed BullMQ job at (retryAfter + 1) * 1000 ms", async () => {
    const queueAdd = vi.fn(async () => ({ id: "delayed-1" }));
    const rateErr = new ChannexRateLimitError({
      bucket: "avail",
      propertyId: "chx-prop-1",
      retryAfterSeconds: 12,
    });

    const processor = createAriSyncProcessor({
      pushAri: async () => {
        throw rateErr;
      },
      queue: { add: queueAdd },
    });

    const jobData: AriSyncJobData = {
      channex_property_id: "chx-prop-1",
      hotel_id: "hotel-uuid-1",
      bucket: "avail",
      values: [
        { property_id: "chx-prop-1", date: "2026-06-01", availability: 4 },
      ],
    };

    const result = await processor(makeAriJob(jobData, "ari-avail"));
    expect(result).toEqual({
      status: "requeued_delayed",
      channex_property_id: "chx-prop-1",
      bucket: "avail",
      delayMs: 13_000,
      retryAfterSeconds: 12,
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "ari-avail",
      jobData,
      expect.objectContaining({
        delay: 13_000,
        attempts: 5,
      }),
    );
  });

  it("routes 401 ChannexAuthHaltedError to onPoAlert and throws UnrecoverableError (0 retries)", async () => {
    const onPoAlert = vi.fn();
    const authErr = new ChannexAuthHaltedError("Revoked API key");
    const processor = createAriSyncProcessor({
      pushAri: async () => {
        throw authErr;
      },
      onPoAlert,
    });

    await expect(
      processor(
        makeAriJob({
          channex_property_id: "chx-prop-1",
          bucket: "avail",
          values: [{ property_id: "chx-prop-1", availability: 2 }],
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(onPoAlert).toHaveBeenCalledTimes(1);
    expect(onPoAlert).toHaveBeenCalledWith({
      channex_property_id: "chx-prop-1",
      bucket: "avail",
      error: authErr,
    });
  });

  it("routes 404 ChannexReprovisionRequiredError to onReprovisionRequired and throws UnrecoverableError (0 retries)", async () => {
    const onReprovisionRequired = vi.fn();
    const reprovErr = new ChannexReprovisionRequiredError({
      channexPropertyId: "chx-prop-404",
    });

    const processor = createAriSyncProcessor({
      pushAri: async () => {
        throw reprovErr;
      },
      onReprovisionRequired,
    });

    await expect(
      processor(
        makeAriJob({
          channex_property_id: "chx-prop-404",
          bucket: "restr",
          values: [{ property_id: "chx-prop-404", rate: 2500 }],
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(onReprovisionRequired).toHaveBeenCalledTimes(1);
    expect(onReprovisionRequired).toHaveBeenCalledWith({
      channex_property_id: "chx-prop-404",
      bucket: "restr",
      error: reprovErr,
    });
  });

  it("routes 422 ChannexNonRetryableError to onDeadLetter with error details and throws UnrecoverableError", async () => {
    const onDeadLetter = vi.fn();
    const details = { errors: { rate: ["must be >= 0"] } };
    const err422 = new ChannexNonRetryableError(
      422,
      "Unprocessable ARI payload",
      details,
    );

    const processor = createAriSyncProcessor({
      pushAri: async () => {
        throw err422;
      },
      onDeadLetter,
    });

    await expect(
      processor(
        makeAriJob({
          channex_property_id: "chx-prop-1",
          bucket: "restr",
          values: [{ property_id: "chx-prop-1", rate: -10 }],
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(onDeadLetter).toHaveBeenCalledTimes(1);
    expect(onDeadLetter).toHaveBeenCalledWith({
      channex_property_id: "chx-prop-1",
      bucket: "restr",
      statusCode: 422,
      details,
      error: err422,
    });
  });

  it("rethrows 5xx ChannexTransientError as-is (NOT UnrecoverableError) for BullMQ 5x backoff", async () => {
    const transientErr = new ChannexTransientError({
      statusCode: 502,
      message: "Bad Gateway",
    });

    const processor = createAriSyncProcessor({
      pushAri: async () => {
        throw transientErr;
      },
    });

    let caught: unknown;
    try {
      await processor(
        makeAriJob({
          channex_property_id: "chx-prop-1",
          bucket: "avail",
          values: [{ property_id: "chx-prop-1", availability: 3 }],
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(transientErr);
    expect(caught).not.toBeInstanceOf(UnrecoverableError);
  });
});

describe("booking-ingest.worker.ts", () => {
  it("hard-blocks forbidden /messages, /message_threads, /live_feed and any filter[property_id] query", () => {
    expect(BOOKING_INGEST_QUEUE_NAME).toBe("channex-booking-ingest");
    expect(BOOKING_FEED_PATH).toBe("/api/v1/booking_revisions/feed");
    expect(FORBIDDEN_CHANNEX_FEED_PATHS).toEqual([
      "/messages",
      "/message_threads",
      "/live_feed",
    ]);

    expect(() =>
      assertAllowedBookingFeedPath(
        "/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=100",
      ),
    ).not.toThrow();

    for (const forbiddenPath of [
      "/messages",
      "/api/v1/messages",
      "/message_threads",
      "/api/v1/message_threads",
      "/live_feed",
      "/api/v1/live_feed",
      "/api/v1/booking_revisions/feed?filter[property_id]=prop-1",
      "/api/v1/booking_revisions/feed?pagination[page]=1&filter%5Bproperty_id%5D=prop-1",
    ]) {
      expect(() => assertAllowedBookingFeedPath(forbiddenPath)).toThrow(
        UnrecoverableError,
      );
    }

    const built = buildGlobalBookingFeedPath(1);
    expect(built).toBe(
      `/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=${CHANNEX_PAGE_LIMIT}`,
    );
    expect(built).not.toContain("filter[property_id]");
  });

  it("enforces strict Commit-Before-ACK order and never calls POST /ack on DB crash before COMMIT", async () => {
    const timeline: string[] = [];
    const getCalls: string[] = [];
    const postCalls: string[] = [];

    const client: BookingFeedHttpClient = {
      async get<T>(path: string) {
        getCalls.push(path);
        return {
          status: 200,
          ok: true,
          data: {
            data: [
              {
                id: "rev-001",
                attributes: {
                  booking_id: "bk-001",
                  property_id: "chx-prop-A",
                  status: "new",
                  customer: {
                    name: "Asha",
                    surname: "Rao",
                    mail: "asha.rao@example.com",
                    phone: "+919876543210",
                  },
                },
              },
            ],
            meta: { page: 1, limit: 100, total: 1 },
          } as T,
        };
      },
      async post<T>(path: string) {
        timeline.push(`ACK:${path}`);
        postCalls.push(path);
        return { status: 200, ok: true, data: {} as T };
      },
    };

    // 1. Simulated DB crash before COMMIT -> POST /ack MUST NEVER be called
    const crashingStore: BookingIngestStore = {
      async withTransaction(fn) {
        timeline.push("TX_BEGIN_CRASH");
        const tx: BookingIngestTx = {
          async findExistingGuestPii() {
            return null;
          },
          async upsertBookingRevision() {
            timeline.push("UPSERT_BEFORE_CRASH");
          },
        };
        await fn(tx);
        timeline.push("TX_CRASH_BEFORE_COMMIT");
        throw new Error("Simulated PostgreSQL crash before COMMIT");
      },
    };

    await expect(
      ingestBookingRevisionsFeed({ client, store: crashingStore }),
    ).rejects.toThrow("Simulated PostgreSQL crash before COMMIT");
    expect(postCalls).toHaveLength(0);

    // 2. Clean commit -> COMMIT happens strictly before POST /ack
    timeline.length = 0;
    getCalls.length = 0;

    const committedStore: BookingIngestStore = {
      async withTransaction(fn) {
        timeline.push("TX_BEGIN");
        const tx: BookingIngestTx = {
          async findExistingGuestPii() {
            return null;
          },
          async upsertBookingRevision() {
            timeline.push("UPSERT");
          },
        };
        const res = await fn(tx);
        timeline.push("TX_COMMIT");
        return res;
      },
    };

    const result = await ingestBookingRevisionsFeed({
      client,
      store: committedStore,
    });

    expect(result).toEqual({
      pagesFetched: 1,
      revisionsCommitted: 1,
      revisionsAcked: 1,
      revisionIds: ["rev-001"],
    });
    expect(getCalls).toEqual([
      "/api/v1/booking_revisions/feed?pagination[page]=1&pagination[limit]=100",
    ]);
    expect(postCalls).toEqual(["/api/v1/booking_revisions/rev-001/ack"]);
    expect(timeline).toEqual([
      "TX_BEGIN",
      "UPSERT",
      "TX_COMMIT",
      "ACK:/api/v1/booking_revisions/rev-001/ack",
    ]);
  });

  it('preserves real local guest PII when re-ingesting an ACKed revision with "***" masked fields and never logs raw booking JSON', async () => {
    const dbByBookingId = new Map<string, PersistedBookingRevision>();
    const logChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(chunk.toString());
        cb();
      },
    });
    const logger = createStandaloneLogger({
      name: "booking-ingest-test",
      level: "info",
      stream: logStream,
    });

    const store: BookingIngestStore = {
      async withTransaction(fn) {
        const tx: BookingIngestTx = {
          async findExistingGuestPii(
            bookingId: string,
          ): Promise<GuestPiiFields | null> {
            return dbByBookingId.get(bookingId)?.guest ?? null;
          },
          async upsertBookingRevision(record: PersistedBookingRevision) {
            dbByBookingId.set(record.booking_id, record);
          },
        };
        return fn(tx);
      },
    };

    let feedPass = 0;
    const client: BookingFeedHttpClient = {
      async get<T>() {
        feedPass += 1;
        if (feedPass === 1) {
          return {
            status: 200,
            ok: true,
            data: {
              data: [
                {
                  id: "rev-100",
                  attributes: {
                    booking_id: "bk-100",
                    property_id: "chx-prop-1",
                    status: "new",
                    customer: {
                      name: "Vikram",
                      surname: "Mehta",
                      email: "vikram.mehta@example.com",
                      phone: "+919900112233",
                    },
                  },
                },
              ],
              meta: { page: 1, limit: 100, total: 1 },
            } as T,
          };
        }

        // Second fetch returns Channex post-ACK masked "***" PII
        return {
          status: 200,
          ok: true,
          data: {
            data: [
              {
                id: "rev-101",
                attributes: {
                  booking_id: "bk-100",
                  property_id: "chx-prop-1",
                  status: "modified",
                  customer: {
                    name: CHANNEX_MASKED_PII,
                    surname: CHANNEX_MASKED_PII,
                    email: CHANNEX_MASKED_PII,
                    phone: CHANNEX_MASKED_PII,
                  },
                },
              },
            ],
            meta: { page: 1, limit: 100, total: 1 },
          } as T,
        };
      },
      async post<T>() {
        return { status: 200, ok: true, data: {} as T };
      },
    };

    // Pass 1: stores unmasked PII
    await ingestBookingRevisionsFeed({ client, store, logger });
    expect(dbByBookingId.get("bk-100")?.guest).toEqual({
      name: "Vikram",
      surname: "Mehta",
      email: "vikram.mehta@example.com",
      phone: "+919900112233",
    });

    // Pass 2: masked "***" payload must NOT overwrite real local PII
    await ingestBookingRevisionsFeed({ client, store, logger });
    expect(dbByBookingId.get("bk-100")?.guest).toEqual({
      name: "Vikram",
      surname: "Mehta",
      email: "vikram.mehta@example.com",
      phone: "+919900112233",
    });

    // Ensure logs NEVER emit raw guest PII or booking payload
    const rawLogs = logChunks.join("");
    expect(rawLogs).not.toContain("vikram.mehta@example.com");
    expect(rawLogs).not.toContain("+919900112233");
    expect(rawLogs).not.toContain("Vikram");
    expect(rawLogs).not.toContain("Mehta");
  });

  it("blocks forbidden feedPath inside createBookingIngestProcessor without calling client", async () => {
    const getSpy = vi.fn();
    const postSpy = vi.fn();
    const processor = createBookingIngestProcessor({
      client: { get: getSpy, post: postSpy },
      store: {
        async withTransaction(fn) {
          return fn({
            findExistingGuestPii: async () => null,
            upsertBookingRevision: async () => undefined,
          });
        },
      },
    });

    await expect(
      processor({
        id: "job-forbidden",
        name: "poll",
        data: { feedPath: "/api/v1/live_feed" },
      } as unknown as Parameters<typeof processor>[0]),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(getSpy).not.toHaveBeenCalled();
    expect(postSpy).not.toHaveBeenCalled();
  });
});
