import { describe, expect, it } from "vitest";
import { redisKeys } from "../../apps/cloud-worker/dist/redis-keys.js";
import {
  type AriDeadLetterEvent,
  type AriDirtyBatchJobData,
  type AriOwnerSseAlertEvent,
  type AriSyncDataSource,
  createAriSyncProcessor,
} from "../../apps/cloud-worker/dist/workers/ari-sync.worker.js";
import {
  RedisChannexStateStore,
  type RedisGovernorClient,
} from "../../apps/cloud-worker/dist/workers/redis-governor.js";
import {
  ALL_CHANNEX_WEEKDAYS,
  ChannexRateLimitError,
  createChannexConfig,
  createChannexHttpClient,
  pushChannexAvailability,
  pushChannexRestrictions,
  upsertChannexAvailabilityRule,
  verifyAriReadback,
} from "../../packages/channex-client/dist/index.js";
import { ValidationError } from "../../packages/core/dist/index.js";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";

class CooldownTrackingRedisDouble implements RedisGovernorClient {
  readonly entries = new Map<
    string,
    { value: string; expiresAtMs: number | null }
  >();
  readonly setCalls: Array<{ key: string; value: string; pxMs?: number }> = [];
  private nowMs = 1_700_000_000_000;

  private readEntry(key: string) {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= this.nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    return this.readEntry(key)?.value ?? null;
  }

  async set(
    key: string,
    value: string | Buffer | number,
    ...args: Array<string | number>
  ): Promise<"OK" | null> {
    let pxMs: number | undefined;
    if (args[0] === "PX" && args[1] !== undefined) {
      pxMs = Number(args[1]);
    }
    const isNx = args.includes("NX");
    if (isNx && this.readEntry(key) !== undefined) {
      return null;
    }
    this.entries.set(key, {
      value: String(value),
      expiresAtMs: pxMs !== undefined ? this.nowMs + pxMs : null,
    });
    this.setCalls.push({
      key,
      value: String(value),
      ...(pxMs !== undefined ? { pxMs } : {}),
    });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const k of keys) {
      if (this.entries.delete(k)) {
        count += 1;
      }
    }
    return count;
  }

  async pttl(key: string): Promise<number> {
    const entry = this.readEntry(key);
    if (entry === undefined) {
      return -2;
    }
    if (entry.expiresAtMs === null) {
      return -1;
    }
    return Math.max(0, entry.expiresAtMs - this.nowMs);
  }

  async eval(
    _script: string,
    numkeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    if (numkeys === 1) {
      // Lock compare-and-delete
      const [lockKey, token] = args as [string, string];
      if (this.readEntry(lockKey)?.value === token) {
        this.entries.delete(lockKey);
        return 1;
      }
      return 0;
    }
    // 3-key rate limit allow
    return [1, 0, 1, 1, 1, 60_000];
  }
}

describe("Gate 17: ARI Push Warnings, Cooldown Isolation, Readback & Channel Rules", () => {
  it("classifies 200 OK with empty data + min_price warning as REJECTED_WARNING, flags hasPriceBoundWarning, extracts taskId, 0 retries, and triggers Owner SSE + CHANNEX_ARI_WARNING dead-letter", async () => {
    let fetchCount = 0;
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate17_warning_key",
      defaultGroupId: VALID_UUID,
    });
    const client = createChannexHttpClient(config, async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          data: [],
          meta: {
            message: "Success",
            task_id: "task-chx-price-bound-99",
            warnings: [
              {
                rate: "50.00",
                warning: { rate: ["below min_price"] },
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const result = await pushChannexRestrictions(client, [
      {
        property_id: "prop_A",
        rate_plan_id: "rp_1",
        date: "2026-12-20",
        rate: "50.00",
      },
    ]);

    expect(result.status).toBe("REJECTED_WARNING");
    expect(result.hasPriceBoundWarning).toBe(true);
    expect(result.channexTaskId).toBe("task-chx-price-bound-99");
    expect(result.warnings).toHaveLength(1);
    expect(fetchCount).toBe(1); // Strictly 0 retries

    // Verify worker integration: emits Owner SSE alert & CHANNEX_ARI_WARNING dead-letter with 0 retries (1 fetch total)
    const sseAlerts: AriOwnerSseAlertEvent[] = [];
    const deadLetters: AriDeadLetterEvent[] = [];
    let workerFetchCount = 0;

    const workerClient = createChannexHttpClient(config, async () => {
      workerFetchCount += 1;
      return new Response(
        JSON.stringify({
          data: [],
          meta: {
            message: "Success",
            task_id: "task-chx-price-bound-99",
            warnings: [
              {
                rate: "50.00",
                warning: { rate: ["below min_price"] },
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const dataSource: AriSyncDataSource = {
      async consumePendingDirtyMarkers() {
        return {
          markerIds: ["m-warn-1"],
          dateFrom: "2026-12-20",
          dateTo: "2026-12-20",
          ratePlanIds: ["rp_1"],
        };
      },
      async computeLiveAvailability() {
        return [];
      },
      async computeLiveRestrictions() {
        return [
          {
            property_id: "prop_A",
            rate_plan_id: "rp_1",
            date: "2026-12-20",
            rate: "50.00",
          },
        ];
      },
    };

    const processor = createAriSyncProcessor({
      channexClient: workerClient,
      dataSource,
      onOwnerSseAlert: (evt) => {
        sseAlerts.push(evt);
      },
      onDeadLetter: (evt) => {
        deadLetters.push(evt);
      },
    });

    const job = {
      id: "job-gate17-warn",
      name: "ari-restr",
      data: {
        hotel_id: "hotel_A",
        channex_property_id: "prop_A",
        bucket: "restr",
        mode: "dirty_recompute",
        lane: "debounce",
      } satisfies AriDirtyBatchJobData,
    } as unknown as Parameters<typeof processor>[0];

    const workerRes = await processor(job);
    expect(workerRes.status).toBe("warning_dead_lettered");
    expect(workerFetchCount).toBe(1); // Strictly 0 retries
    expect(sseAlerts).toHaveLength(1);
    expect(sseAlerts[0]?.code).toBe("CHANNEX_PRICE_BOUND_WARNING");
    expect(sseAlerts[0]?.channex_task_id).toBe("task-chx-price-bound-99");
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]?.code).toBe("CHANNEX_ARI_WARNING");
    expect(deadLetters[0]?.channex_task_id).toBe("task-chx-price-bound-99");
  });

  it("sets chx:cooldown:global (19000ms) on RateLimit r=1;t=18 and isolates 429 restr cooldown (31000ms) so urgent avail===0 stays unblocked", async () => {
    const fakeRedis = new CooldownTrackingRedisDouble();
    const stateStore = new RedisChannexStateStore(fakeRedis);

    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate17_cooldown_key",
      defaultGroupId: VALID_UUID,
    });

    // 1. 200 OK with RateLimit: "api-key-route-minute";r=1;t=18 -> preemptive chx:cooldown:global for 19000ms
    const preemptiveClient = createChannexHttpClient(
      config,
      async () =>
        new Response(JSON.stringify({ data: [{ id: "task-1" }] }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            RateLimit: '"api-key-route-minute";r=1;t=18',
          },
        }),
      { stateStore },
    );

    await pushChannexAvailability(preemptiveClient, [
      {
        property_id: "prop_A",
        room_type_id: "rt_1",
        date: "2026-12-20",
        availability: 5,
      },
    ]);

    const globalSet = fakeRedis.setCalls.find(
      (c) => c.key === redisKeys.channexCooldownGlobal(),
    );
    expect(globalSet).toBeDefined();
    expect(globalSet?.pxMs).toBe(19_000);

    // Clear global cooldown to test isolated 429 on restr vs urgent avail === 0
    await fakeRedis.del(redisKeys.channexCooldownGlobal());

    // 2. 429 on restr (details.id: "prop_A", retry_after: 30) -> sets ONLY chx:cooldown:prop:restr:prop_A (31000ms)
    let availPushCalls = 0;
    const isolatedClient = createChannexHttpClient(
      config,
      async (input) => {
        const url = String(input);
        if (url.includes("/api/v1/restrictions")) {
          return new Response(
            JSON.stringify({
              errors: {
                code: "too_many_requests",
                title: "Too Many Requests",
                details: {
                  id: "prop_A",
                  retry_after: 30,
                },
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "30",
              },
            },
          );
        }
        availPushCalls += 1;
        return new Response(
          JSON.stringify({ data: [{ id: "task-avail-0" }] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
      { stateStore },
    );

    await expect(
      pushChannexRestrictions(isolatedClient, [
        {
          property_id: "prop_A",
          rate_plan_id: "rp_1",
          date: "2026-12-20",
          rate: "2500.00",
        },
      ]),
    ).rejects.toBeInstanceOf(ChannexRateLimitError);

    expect(
      await fakeRedis.pttl(redisKeys.channexCooldownPropRestr("prop_A")),
    ).toBe(31_000);
    expect(
      await fakeRedis.pttl(redisKeys.channexCooldownPropAvail("prop_A")),
    ).toBe(-2);
    expect(await fakeRedis.pttl(redisKeys.channexCooldownGlobal())).toBe(-2);

    // Urgent availability === 0 for prop_A MUST remain completely unblocked!
    const urgentAvailRes = await pushChannexAvailability(isolatedClient, [
      {
        property_id: "prop_A",
        room_type_id: "rt_1",
        date: "2026-12-20",
        availability: 0,
      },
    ]);
    expect(urgentAvailRes.status).toBe("SUCCEEDED");
    expect(availPushCalls).toBe(1);
  });

  it("flags DRIFT_OR_MISSING_PROPERTY via verifyAriReadback when GET /availability returns 200 OK { data: {} }", async () => {
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate17_readback_key",
      defaultGroupId: VALID_UUID,
    });
    const client = createChannexHttpClient(
      config,
      async () =>
        new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const readback = await verifyAriReadback(client, {
      propertyId: "prop_missing",
      dateFrom: "2026-12-20",
      dateTo: "2026-12-22",
      availability: [
        {
          roomTypeId: "rt_1",
          date: "2026-12-20",
          availability: 4,
        },
      ],
    });

    expect(readback.status).toBe("DRIFT_OR_MISSING_PROPERTY");
  });

  it("enforces Channel Availability Rules validation (days:[], start===end, 51st rule cap -> 0 fetches) and accepts valid perpetual availability_offset rule", async () => {
    let fetchCount = 0;
    const config = createChannexConfig({
      appEnv: "staging",
      baseUrl: "https://staging.channex.io",
      apiKey: "gate17_rules_key",
      defaultGroupId: VALID_UUID,
    });
    const client = createChannexHttpClient(config, async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          data: { id: "rule-created-1", type: "channel_availability_rule" },
        }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    // 1. days: [] -> ValidationError (422), 0 fetches
    let daysErr: unknown;
    try {
      await upsertChannexAvailabilityRule(client, {
        title: "Empty Days Rule",
        type: "availability_offset",
        value: 2,
        start_date: "2026-12-20",
        end_date: null,
        days: [],
        affected_channels: ["ch_booking"],
        affected_room_types: ["rt_1"],
      });
    } catch (err) {
      daysErr = err;
    }
    expect(daysErr).toBeInstanceOf(ValidationError);
    expect((daysErr as ValidationError).statusCode).toBe(422);
    expect(fetchCount).toBe(0);

    // 2. start_date === end_date -> ValidationError (422), 0 fetches
    let sameDateErr: unknown;
    try {
      await upsertChannexAvailabilityRule(client, {
        title: "Same Start End Rule",
        type: "availability_offset",
        value: 2,
        start_date: "2026-12-20",
        end_date: "2026-12-20",
        days: [...ALL_CHANNEX_WEEKDAYS],
        affected_channels: ["ch_booking"],
        affected_room_types: ["rt_1"],
      });
    } catch (err) {
      sameDateErr = err;
    }
    expect(sameDateErr).toBeInstanceOf(ValidationError);
    expect((sameDateErr as ValidationError).statusCode).toBe(422);
    expect(fetchCount).toBe(0);

    // 3. 51st rule on a channel -> ValidationError (422), 0 fetches
    let capErr: unknown;
    try {
      await upsertChannexAvailabilityRule(
        client,
        {
          title: "Rule 51 Overflow",
          type: "availability_offset",
          value: 2,
          start_date: "2026-12-20",
          end_date: null,
          days: [...ALL_CHANNEX_WEEKDAYS],
          affected_channels: ["ch_booking"],
          affected_room_types: ["rt_1"],
        },
        { existingRuleCountForChannel: { ch_booking: 50 } },
      );
    } catch (err) {
      capErr = err;
    }
    expect(capErr).toBeInstanceOf(ValidationError);
    expect((capErr as ValidationError).statusCode).toBe(422);
    expect(fetchCount).toBe(0);

    // 4. Valid perpetual rule: end_date: null + all 7 weekdays + availability_offset + value: 2 -> passes cleanly
    const created = await upsertChannexAvailabilityRule(
      client,
      {
        title: "Hold 2 Rooms Buffer",
        type: "availability_offset",
        value: 2,
        start_date: "2026-12-20",
        end_date: null,
        days: [...ALL_CHANNEX_WEEKDAYS],
        affected_channels: ["ch_booking"],
        affected_room_types: ["rt_1"],
      },
      { existingRuleCountForChannel: { ch_booking: 10 } },
    );

    expect(created.id).toBe("rule-created-1");
    expect(created.payload.end_date).toBeNull();
    expect(created.payload.days).toEqual([...ALL_CHANNEX_WEEKDAYS]);
    expect(created.payload.type).toBe("availability_offset");
    expect(created.payload.value).toBe(2);
    expect(fetchCount).toBe(1);
  });
});
