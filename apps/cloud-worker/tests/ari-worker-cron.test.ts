import { randomUUID } from "node:crypto";
import {
  type ChannexAvailabilityUpdate,
  type ChannexRestrictionUpdate,
  createChannexConfig,
  createChannexHttpClient,
} from "@proffkit/channex-client";
import type { Job, JobsOptions } from "bullmq";
import { describe, expect, it } from "vitest";
import {
  type CronRedisClient,
  computeNightlySyncOffsetSeconds,
  createCronScheduler,
  getHotelNightlySyncTargetSeconds,
  InMemoryNightlySyncDedupeStore,
  isHotelInNightlySyncWindow,
  runNightlyFullSyncTick,
  sha256ToUint32,
} from "../src/cron.js";
import {
  ARI_DEBOUNCE_DELAY_MS,
  ARI_PRIORITY_DEBOUNCE,
  ARI_PRIORITY_EXPRESS,
  ARI_PRIORITY_NIGHTLY,
  type AriDeadLetterEvent,
  type AriDirtyScope,
  type AriOwnerSseAlertEvent,
  type AriSyncAnyJobData,
  type AriSyncDataSource,
  type AriSyncDelayQueueLike,
  type AriSyncJobResult,
  buildAriDebounceJobId,
  buildAriNightlyJobId,
  type ChannexHttpAuditRecord,
  createAriSyncProcessor,
  enqueueAriDirtyBatch,
} from "../src/workers/ari-sync.worker.js";

const VALID_GROUP_UUID = "11111111-2222-4333-8444-555555555555";

interface FakeQueuedJob {
  readonly name: string;
  readonly data: AriSyncAnyJobData;
  readonly opts: JobsOptions;
  state: "delayed" | "waiting" | "active" | "removed";
}

class InMemoryAriQueue implements AriSyncDelayQueueLike {
  readonly jobsById = new Map<string, FakeQueuedJob>();
  readonly addHistory: FakeQueuedJob[] = [];
  readonly removedJobIds: string[] = [];

  async add(
    name: string,
    data: AriSyncAnyJobData,
    opts: JobsOptions = {},
  ): Promise<FakeQueuedJob> {
    const id = opts.jobId ?? `auto-${this.addHistory.length + 1}`;
    const entry: FakeQueuedJob = {
      name,
      data,
      opts: { ...opts, jobId: id },
      state: (opts.delay ?? 0) > 0 ? "delayed" : "waiting",
    };
    this.jobsById.set(id, entry);
    this.addHistory.push(entry);
    return entry;
  }

  async getJob(jobId: string) {
    const existing = this.jobsById.get(jobId);
    if (existing === undefined || existing.state === "removed") {
      return null;
    }
    return {
      id: jobId,
      getState: async () => existing.state,
      remove: async () => {
        existing.state = "removed";
        this.jobsById.delete(jobId);
        this.removedJobIds.push(jobId);
      },
    };
  }
}

class InMemoryFifoLockStore {
  private readonly locks = new Map<string, string>();

  async acquireAriLock(
    bucket: "avail" | "restr",
    propertyId: string,
    token: string,
  ): Promise<boolean> {
    const key = `chx:lock:ari:${bucket}:${propertyId}`;
    if (this.locks.has(key)) {
      return false;
    }
    this.locks.set(key, token);
    return true;
  }

  async releaseAriLock(
    bucket: "avail" | "restr",
    propertyId: string,
    token: string,
  ): Promise<boolean> {
    const key = `chx:lock:ari:${bucket}:${propertyId}`;
    if (this.locks.get(key) === token) {
      this.locks.delete(key);
      return true;
    }
    return false;
  }

  isLocked(bucket: "avail" | "restr", propertyId: string): boolean {
    return this.locks.has(`chx:lock:ari:${bucket}:${propertyId}`);
  }
}

class InMemoryCronRedis implements CronRedisClient {
  readonly store = new Map<string, string>();

  async set(
    key: string,
    value: string,
    _expiryMode: "EX",
    _ttlSeconds: number,
    nx: "NX",
  ): Promise<"OK" | null> {
    if (nx === "NX" && this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return "OK";
  }

  async eval(
    _script: string,
    _numkeys: number,
    key: string,
    ownerId: string,
  ): Promise<number> {
    if (this.store.get(key) === ownerId) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
}

function makeFakeJob(
  data: AriSyncAnyJobData,
  name = "ari-dirty-batch",
): Job<AriSyncAnyJobData, AriSyncJobResult> {
  return {
    id: `job-${Math.random().toString(36).slice(2, 8)}`,
    name,
    data,
  } as unknown as Job<AriSyncAnyJobData, AriSyncJobResult>;
}

describe("2-Speed Enqueue (Express 0ms Priority 1 vs 3s Priority 5 Debounce vs Priority 10 Nightly)", () => {
  it("coalesces normal edits into 3,000ms priority-5 debounce and preempts debounce immediately on availability === 0 Express Lane", async () => {
    const queue = new InMemoryAriQueue();
    const debounceId = buildAriDebounceJobId("avail", "chx-prop-1");

    // 1. First normal edit -> Debounce lane (3,000ms, priority 5)
    const d1 = await enqueueAriDirtyBatch(queue, {
      hotelId: "hotel-1",
      channexPropertyId: "chx-prop-1",
      bucket: "avail",
      availability: 6,
    });
    expect(d1).toEqual({
      lane: "debounce",
      jobId: debounceId,
      jobName: "ari-debounce-avail",
      delayMs: ARI_DEBOUNCE_DELAY_MS,
      priority: ARI_PRIORITY_DEBOUNCE,
      preemptedDebounceJob: false,
    });
    expect(queue.jobsById.size).toBe(1);

    // 2. Rapid second normal edit -> coalesces into the same deterministic debounce jobId
    const d2 = await enqueueAriDirtyBatch(queue, {
      hotelId: "hotel-1",
      channexPropertyId: "chx-prop-1",
      bucket: "avail",
      availability: 4,
    });
    expect(d2.lane).toBe("debounce");
    expect(d2.jobId).toBe(debounceId);
    expect(queue.jobsById.size).toBe(1);

    // 3. Last bed sells out (availability === 0) -> Express lane (0ms, priority 1) preempts debounce job
    const express = await enqueueAriDirtyBatch(queue, {
      hotelId: "hotel-1",
      channexPropertyId: "chx-prop-1",
      bucket: "avail",
      availability: 0,
    });
    expect(express.lane).toBe("express");
    expect(express.delayMs).toBe(0);
    expect(express.priority).toBe(ARI_PRIORITY_EXPRESS);
    expect(express.preemptedDebounceJob).toBe(true);
    expect(queue.jobsById.has(debounceId)).toBe(false);
    expect(queue.removedJobIds).toContain(debounceId);

    const expressQueued = queue.jobsById.get(express.jobId);
    expect(expressQueued?.opts.delay).toBe(0);
    expect(expressQueued?.opts.priority).toBe(1);

    // 4. Nightly full sync lane -> priority 10, deterministic operationalDate jobId
    const nightly = await enqueueAriDirtyBatch(queue, {
      hotelId: "hotel-1",
      channexPropertyId: "chx-prop-1",
      bucket: "restr",
      lane: "nightly",
      operationalDate: "2026-06-01",
      dateFrom: "2026-06-01",
      dateTo: "2027-05-31",
    });
    expect(nightly.lane).toBe("nightly");
    expect(nightly.priority).toBe(ARI_PRIORITY_NIGHTLY);
    expect(nightly.delayMs).toBe(0);
    expect(nightly.jobId).toBe(
      buildAriNightlyJobId("restr", "chx-prop-1", "2026-06-01"),
    );
  });
});

describe("ARI Sync Worker: Live Truth Recompute, FIFO Mutex, Warning Dead-Letter & SSE Alerts", () => {
  it("recomputes fresh current truth at send time after 5 bookings + 2 cancellations occur during 429 cooldown", async () => {
    const queue = new InMemoryAriQueue();
    const lockStore = new InMemoryFifoLockStore();
    const auditLog: ChannexHttpAuditRecord[] = [];
    const sentBodies: Array<{ values: ChannexAvailabilityUpdate[] }> = [];

    // Live PMS inventory state: starts at 10 beds
    let liveAvailableBeds = 10;
    let pendingMarkers: string[] = ["dirty-initial"];
    let fetchAttempt = 0;

    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "staging_test_key_redacted",
      defaultGroupId: VALID_GROUP_UUID,
    });

    const channexClient = createChannexHttpClient(
      config,
      async (_url, init) => {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          return new Response(
            JSON.stringify({
              errors: {
                title: "Too Many Requests",
                details: { id: "chx-prop-1", retry_after: 15 },
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "15",
              },
            },
          );
        }

        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          values: ChannexAvailabilityUpdate[];
        };
        sentBodies.push(parsed);
        return new Response(
          JSON.stringify({
            data: [{ id: "task-live-recompute-001", type: "task" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { routeErrors: true },
    );

    const dataSource: AriSyncDataSource = {
      async consumePendingDirtyMarkers() {
        if (pendingMarkers.length === 0) {
          return null;
        }
        const ids = [...pendingMarkers];
        pendingMarkers = [];
        return { markerIds: ids };
      },
      async requeueDirtyMarkers(_hotelId, _propId, _bucket, scope) {
        pendingMarkers.push(...scope.markerIds);
      },
      async computeLiveAvailability(_hotelId, channexPropertyId) {
        return [
          {
            property_id: channexPropertyId,
            room_type_id: "rt-dorm-8f",
            date: "2026-07-01",
            availability: liveAvailableBeds,
          },
          {
            property_id: channexPropertyId,
            room_type_id: "rt-dorm-8f",
            date: "2026-07-02",
            availability: liveAvailableBeds,
          },
        ];
      },
      async computeLiveRestrictions() {
        return [];
      },
      async recordHttpAudit(record) {
        auditLog.push(record);
      },
    };

    const processor = createAriSyncProcessor({
      channexClient,
      dataSource,
      stateStore: lockStore,
      queue,
    });

    const jobData: AriSyncAnyJobData = {
      hotel_id: "hotel-1",
      channex_property_id: "chx-prop-1",
      bucket: "avail",
      mode: "dirty_recompute",
      lane: "debounce",
      correlation_id: "corr-live-1",
    };

    // Attempt 1 hits 429 -> 0%-CPU delayed requeue at (15 + 1) * 1000 = 16,000ms and releases FIFO lock
    const firstResult = await processor(makeFakeJob(jobData));
    expect(firstResult).toEqual({
      status: "requeued_delayed",
      channex_property_id: "chx-prop-1",
      bucket: "avail",
      delayMs: 16_000,
      retryAfterSeconds: 15,
    });
    expect(lockStore.isLocked("avail", "chx-prop-1")).toBe(false);
    expect(queue.addHistory).toHaveLength(1);
    expect(queue.addHistory[0]?.opts.delay).toBe(16_000);

    // During cooldown: 5 bookings (-5 beds) and 2 cancellations (+2 beds) -> live truth = 7 beds!
    liveAvailableBeds = liveAvailableBeds - 5 + 2;
    expect(liveAvailableBeds).toBe(7);

    // Requeued job fires after cooldown -> recomputes live truth (7 beds) and compresses 2 days into 1 range!
    const requeuedJobData = queue.addHistory[0]?.data;
    expect(requeuedJobData).toBeDefined();
    if (requeuedJobData === undefined) {
      throw new Error("Expected requeued job data");
    }
    const secondResult = await processor(makeFakeJob(requeuedJobData));
    expect(secondResult.status).toBe("synced");
    expect(lockStore.isLocked("avail", "chx-prop-1")).toBe(false);

    // Sent payload MUST carry fresh truth (availability: 7), compressed into 1 range
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.values).toEqual([
      {
        property_id: "chx-prop-1",
        room_type_id: "rt-dorm-8f",
        date_from: "2026-07-01",
        date_to: "2026-07-02",
        availability: 7,
      },
    ]);

    // Redacted t17b_channex_http_audit persisted with channex_task_id
    expect(auditLog).toHaveLength(1);
    expect(auditLog[0]).toMatchObject({
      hotel_id: "hotel-1",
      channex_property_id: "chx-prop-1",
      bucket: "avail",
      endpoint: "/api/v1/availability",
      status: "SUCCEEDED",
      channex_task_id: "task-live-recompute-001",
      has_price_bound_warning: false,
      correlation_id: "corr-live-1",
    });
    expect(JSON.stringify(auditLog[0])).not.toContain(
      "staging_test_key_redacted",
    );
  });

  it("delays job with 0% CPU when 30s FIFO lock is already held by another worker", async () => {
    const queue = new InMemoryAriQueue();
    const lockStore = new InMemoryFifoLockStore();
    await lockStore.acquireAriLock("avail", "chx-prop-busy", "other-worker");

    let computeCalls = 0;
    const dataSource: AriSyncDataSource = {
      async consumePendingDirtyMarkers() {
        computeCalls += 1;
        return { markerIds: ["m1"] };
      },
      async computeLiveAvailability() {
        computeCalls += 1;
        return [];
      },
      async computeLiveRestrictions() {
        return [];
      },
    };

    const processor = createAriSyncProcessor({
      dataSource,
      stateStore: lockStore,
      queue,
      lockContentionDelayMs: 1_200,
    });

    const result = await processor(
      makeFakeJob({
        hotel_id: "hotel-1",
        channex_property_id: "chx-prop-busy",
        bucket: "avail",
        mode: "dirty_recompute",
        lane: "express",
      }),
    );

    expect(result).toEqual({
      status: "requeued_delayed",
      channex_property_id: "chx-prop-busy",
      bucket: "avail",
      delayMs: 1_200,
      retryAfterSeconds: 2,
      reason: "lock_held",
    });
    expect(computeCalls).toBe(0);
    expect(queue.addHistory).toHaveLength(1);
    expect(queue.addHistory[0]?.opts.delay).toBe(1_200);
    expect(queue.addHistory[0]?.opts.priority).toBe(ARI_PRIORITY_EXPRESS);
  });

  it("dead-letters CHANNEX_ARI_WARNING with 0 retries, emits Owner SSE alert on min_price/max_price, and records channex_task_id audit", async () => {
    const deadLetters: AriDeadLetterEvent[] = [];
    const sseAlerts: AriOwnerSseAlertEvent[] = [];
    const audits: ChannexHttpAuditRecord[] = [];
    let fetchCount = 0;

    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "staging_warn_key_secret",
      defaultGroupId: VALID_GROUP_UUID,
    });

    const channexClient = createChannexHttpClient(
      config,
      async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            data: [],
            meta: {
              task_id: "task-price-bound-777",
              warnings: [
                {
                  code: "MIN_PRICE_VIOLATION",
                  warning:
                    "Rate 150.00 rejected: below property min_price 300.00",
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { routeErrors: true },
    );

    const dataSource: AriSyncDataSource = {
      async consumePendingDirtyMarkers(): Promise<AriDirtyScope> {
        return { markerIds: ["restr-dirty-1"] };
      },
      async computeLiveAvailability() {
        return [];
      },
      async computeLiveRestrictions(
        _hotelId,
        channexPropertyId,
      ): Promise<readonly ChannexRestrictionUpdate[]> {
        return [
          {
            property_id: channexPropertyId,
            rate_plan_id: "rp-dorm-1",
            date: "2026-08-10",
            rate: "150.00",
            stop_sell: false,
          },
        ];
      },
      async recordHttpAudit(record) {
        audits.push(record);
      },
      async recordDeadLetter(event) {
        deadLetters.push(event);
      },
      async emitOwnerSseAlert(alert) {
        sseAlerts.push(alert);
      },
    };

    const processor = createAriSyncProcessor({
      channexClient,
      dataSource,
    });

    // Must resolve without throwing a retryable error -> 0 retries!
    const result = await processor(
      makeFakeJob({
        hotel_id: "hotel-42",
        channex_property_id: "chx-prop-42",
        bucket: "restr",
        mode: "dirty_recompute",
        lane: "debounce",
      }),
    );

    expect(fetchCount).toBe(1);
    expect(result).toMatchObject({
      status: "warning_dead_lettered",
      channex_property_id: "chx-prop-42",
      bucket: "restr",
      chunksSent: 1,
      taskIds: ["task-price-bound-777"],
      hasPriceBoundWarning: true,
    });

    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]?.code).toBe("CHANNEX_ARI_WARNING");
    expect(deadLetters[0]?.channex_task_id).toBe("task-price-bound-777");
    expect(deadLetters[0]?.warnings).toHaveLength(1);

    expect(sseAlerts).toHaveLength(1);
    expect(sseAlerts[0]).toMatchObject({
      code: "CHANNEX_PRICE_BOUND_WARNING",
      hotel_id: "hotel-42",
      channex_property_id: "chx-prop-42",
      bucket: "restr",
      channex_task_id: "task-price-bound-777",
    });

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      hotel_id: "hotel-42",
      channex_property_id: "chx-prop-42",
      bucket: "restr",
      endpoint: "/api/v1/restrictions",
      status: "REJECTED_WARNING",
      channex_task_id: "task-price-bound-777",
      accepted_count: 0,
      warning_count: 1,
      has_price_bound_warning: true,
    });
    expect(JSON.stringify(audits[0])).not.toContain("staging_warn_key_secret");
  });
});

describe("Staggered Nightly Full Sync (02:05–03:05 local window, uniform SHA-256 spread & cron single-instance lock)", () => {
  it("distributes 500 distinct hotel UUIDs uniformly across [0, 3599] with < 25 hotels per minute bucket", () => {
    const minuteBuckets = new Array<number>(60).fill(0);

    for (let i = 0; i < 500; i += 1) {
      const hotelId = randomUUID();
      const uint32 = sha256ToUint32(hotelId);
      expect(Number.isInteger(uint32)).toBe(true);
      expect(uint32).toBeGreaterThanOrEqual(0);
      expect(uint32).toBeLessThanOrEqual(0xffff_ffff);

      const offset = computeNightlySyncOffsetSeconds(hotelId);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(3_599);
      expect(computeNightlySyncOffsetSeconds(hotelId)).toBe(offset);

      const minuteBucket = Math.floor(offset / 60);
      minuteBuckets[minuteBucket] = (minuteBuckets[minuteBucket] ?? 0) + 1;
    }

    const maxPerMinute = Math.max(...minuteBuckets);
    expect(maxPerMinute).toBeLessThan(25);
  });

  it("matches exact 02:05–03:05 local hotel window, deduplicates per operationalDate, and respects cron single-instance lock", async () => {
    const hotelId = "11111111-2222-4333-8444-555555555555";
    const tz = "Asia/Kolkata"; // UTC+05:30
    const targetSec = getHotelNightlySyncTargetSeconds(hotelId);
    expect(targetSec).toBeGreaterThanOrEqual(2 * 3600 + 5 * 60);
    expect(targetSec).toBeLessThan(3 * 3600 + 5 * 60);

    // Convert target local IST second of day on 2026-06-15 into UTC Date
    // Midnight IST (2026-06-15 00:00:00+05:30) = 2026-06-14T18:30:00Z
    const midnightIstUtcMs = Date.parse("2026-06-14T18:30:00Z");
    const exactTargetInstant = new Date(midnightIstUtcMs + targetSec * 1000);
    const twoAmSharpInstant = new Date(midnightIstUtcMs + 2 * 3600 * 1000);
    const beforeTargetInstant = new Date(
      midnightIstUtcMs + (targetSec - 1) * 1000,
    );
    const afterWindowInstant = new Date(
      midnightIstUtcMs + (targetSec + 60) * 1000,
    );

    expect(isHotelInNightlySyncWindow(hotelId, tz, twoAmSharpInstant)).toBe(
      false,
    );
    expect(isHotelInNightlySyncWindow(hotelId, tz, beforeTargetInstant)).toBe(
      false,
    );
    expect(isHotelInNightlySyncWindow(hotelId, tz, exactTargetInstant)).toBe(
      true,
    );
    expect(isHotelInNightlySyncWindow(hotelId, tz, afterWindowInstant)).toBe(
      false,
    );

    const queue = new InMemoryAriQueue();
    const dedupeStore = new InMemoryNightlySyncDedupeStore();
    const hotels = [
      {
        hotelId,
        channexPropertyId: "chx-nightly-prop-1",
        timezone: tz,
      },
    ];

    // Tick 1 at target window -> enqueues avail + restr 365-day jobs at priority 10
    const tick1 = await runNightlyFullSyncTick({
      hotels,
      queue,
      now: exactTargetInstant,
      dedupeStore,
    });
    expect(tick1).toEqual({
      evaluatedHotels: 1,
      enqueuedHotels: [hotelId],
      enqueuedJobs: 2,
      skippedOutsideWindow: 0,
      skippedAlreadyEnqueued: 0,
    });
    expect(queue.addHistory).toHaveLength(2);
    expect(queue.addHistory[0]?.opts.priority).toBe(ARI_PRIORITY_NIGHTLY);
    expect(queue.addHistory[1]?.opts.priority).toBe(ARI_PRIORITY_NIGHTLY);
    expect(queue.addHistory[0]?.data).toMatchObject({
      mode: "nightly_full_sync",
      bucket: "avail",
      operational_date: "2026-06-15",
      date_from: "2026-06-15",
      date_to: "2027-06-14",
    });

    // Tick 2 within same window & operationalDate -> deduplicated (0 new jobs)
    const tick2 = await runNightlyFullSyncTick({
      hotels,
      queue,
      now: new Date(exactTargetInstant.getTime() + 10_000),
      dedupeStore,
    });
    expect(tick2).toEqual({
      evaluatedHotels: 1,
      enqueuedHotels: [],
      enqueuedJobs: 0,
      skippedOutsideWindow: 0,
      skippedAlreadyEnqueued: 1,
    });
    expect(queue.addHistory).toHaveLength(2);

    // Mount in createCronScheduler and verify single-instance lock `cron:lock:nightly_full_sync`
    const cronRedis = new InMemoryCronRedis();
    const schedulerQueue = new InMemoryAriQueue();
    const scheduler = createCronScheduler({
      redis: cronRedis,
      ariSyncQueue: schedulerQueue,
      loadNightlySyncHotels: () => hotels,
    });

    try {
      await cronRedis.set(
        "cron:lock:nightly_full_sync",
        "other-node",
        "EX",
        60,
        "NX",
      );
      const blockedOutcome =
        await scheduler.runNightlyFullSync(exactTargetInstant);
      expect(blockedOutcome).toEqual({ executed: false, reason: "lock_held" });
      expect(schedulerQueue.addHistory).toHaveLength(0);

      cronRedis.store.delete("cron:lock:nightly_full_sync");
      const executedOutcome =
        await scheduler.runNightlyFullSync(exactTargetInstant);
      expect(executedOutcome).toEqual({
        executed: true,
        result: {
          evaluatedHotels: 1,
          enqueuedHotels: [hotelId],
          enqueuedJobs: 2,
          skippedOutsideWindow: 0,
          skippedAlreadyEnqueued: 0,
        },
      });
      expect(schedulerQueue.addHistory).toHaveLength(2);
    } finally {
      scheduler.stop();
    }
  });
});
