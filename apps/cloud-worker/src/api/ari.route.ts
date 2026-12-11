import { randomUUID } from "node:crypto";
import {
  ForbiddenError,
  parseUntrustedJson,
  type TenantContext,
  UnauthorizedError,
} from "@proffkit/core";
import type {
  FastifyInstance,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import { z } from "zod";
import { requireRole } from "./middleware/require-role.js";

export interface ChannelPricingRule {
  id: string;
  hotelId: string;
  channelCode: string;
  ratePlanId: string;
  adjustmentType: "PERCENT" | "FIXED";
  adjustmentValue: number;
  active: boolean;
}

export interface AriRouteOptions {
  requireAuth: preHandlerHookHandler;
  onAvailabilityUpdate?: (
    tenant: TenantContext,
    payload: AvailabilityUpdateInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onRestrictionsUpdate?: (
    tenant: TenantContext,
    payload: RestrictionsUpdateInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

interface HotelParams {
  hotelId: string;
}

interface ChannelRuleParams extends HotelParams {
  ruleId: string;
}

const AvailabilityUpdateSchema = z.object({
  updates: z
    .array(
      z.object({
        roomTypeId: z.string().trim().min(1),
        dateFrom: z.string().trim().min(1),
        dateTo: z.string().trim().min(1),
        availability: z.number().int().min(0),
      }),
    )
    .min(1),
});

export type AvailabilityUpdateInput = z.infer<typeof AvailabilityUpdateSchema>;

const RestrictionsUpdateSchema = z.object({
  updates: z
    .array(
      z
        .object({
          ratePlanId: z.string().trim().min(1),
          dateFrom: z.string().trim().min(1),
          dateTo: z.string().trim().min(1),
          rate: z.union([z.string(), z.number()]).optional(),
          minStayArrival: z.number().int().min(1).optional(),
          stopSell: z.boolean().optional(),
        })
        .passthrough(),
    )
    .min(1),
});

export type RestrictionsUpdateInput = z.infer<typeof RestrictionsUpdateSchema>;

const CreateChannelRuleSchema = z.object({
  channelCode: z.string().trim().min(1),
  ratePlanId: z.string().trim().min(1),
  adjustmentType: z.enum(["PERCENT", "FIXED"]),
  adjustmentValue: z.number(),
  active: z.boolean().optional(),
});

// Explicitly strips any untrusted `hotel_id` / `hotelId` fields sent in request body
const MasterRateUpdateSchema = z
  .object({
    ratePlanId: z.string().trim().min(1),
    dateFrom: z.string().trim().min(1),
    dateTo: z.string().trim().min(1),
    rateMinorUnits: z
      .union([
        z.number().int().min(0),
        z
          .string()
          .regex(/^\d+$/, "rateMinorUnits must be a non-negative integer"),
      ])
      .transform((v) => String(v)),
  })
  .strip();

function requireTenant(request: FastifyRequest): TenantContext {
  if (request.tenant === undefined) {
    throw new UnauthorizedError("Authenticated tenant context is required");
  }
  return request.tenant;
}

function assertTenantHotelMatch(
  request: FastifyRequest,
  hotelIdParam: string,
): TenantContext {
  const tenant = requireTenant(request);
  if (tenant.hotelId !== hotelIdParam) {
    throw new ForbiddenError(
      "Authenticated tenant hotelId does not match target hotelId",
      {
        hotelId: ["Cross-tenant ARI access is forbidden"],
      },
    );
  }
  return tenant;
}

/**
 * Registers RBAC-protected ARI, master rate, export, and revenue endpoints.
 * Strictly guarded by `[requireAuth, requireRole(["OWNER", "MANAGER"])]`.
 */
export function registerAriRoutes(
  app: FastifyInstance,
  options: AriRouteOptions,
): void {
  const managerOrOwnerGuard: preHandlerHookHandler[] = [
    options.requireAuth,
    requireRole(["OWNER", "MANAGER"]),
  ];

  // Phase 1 stepping-stone in-memory channel rules map scoped strictly by hotelId
  const rulesByHotel = new Map<string, Map<string, ChannelPricingRule>>();

  app.put<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/ari/availability",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = assertTenantHotelMatch(request, request.params.hotelId);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        AvailabilityUpdateSchema,
      );

      if (options.onAvailabilityUpdate !== undefined) {
        const result = await options.onAvailabilityUpdate(tenant, parsed);
        return reply.status(202).send(result);
      }

      return reply.status(202).send({
        accepted: true,
        hotelId: tenant.hotelId,
        updatedCount: parsed.updates.length,
      });
    },
  );

  app.put<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/ari/restrictions",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = assertTenantHotelMatch(request, request.params.hotelId);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        RestrictionsUpdateSchema,
      );

      if (options.onRestrictionsUpdate !== undefined) {
        const result = await options.onRestrictionsUpdate(tenant, parsed);
        return reply.status(202).send(result);
      }

      return reply.status(202).send({
        accepted: true,
        hotelId: tenant.hotelId,
        updatedCount: parsed.updates.length,
      });
    },
  );

  app.post<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/ari/channel-rules",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = assertTenantHotelMatch(request, request.params.hotelId);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        CreateChannelRuleSchema,
      );

      const rule: ChannelPricingRule = {
        id: randomUUID(),
        hotelId: tenant.hotelId,
        channelCode: parsed.channelCode,
        ratePlanId: parsed.ratePlanId,
        adjustmentType: parsed.adjustmentType,
        adjustmentValue: parsed.adjustmentValue,
        active: parsed.active ?? true,
      };

      let hotelRules = rulesByHotel.get(tenant.hotelId);
      if (hotelRules === undefined) {
        hotelRules = new Map<string, ChannelPricingRule>();
        rulesByHotel.set(tenant.hotelId, hotelRules);
      }
      hotelRules.set(rule.id, rule);

      return reply.status(201).send({ rule });
    },
  );

  app.get<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/ari/channel-rules",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = assertTenantHotelMatch(request, request.params.hotelId);
      const hotelRules = rulesByHotel.get(tenant.hotelId);
      const rules = hotelRules !== undefined ? [...hotelRules.values()] : [];

      return reply.status(200).send({
        hotelId: tenant.hotelId,
        rules,
      });
    },
  );

  app.delete<{ Params: ChannelRuleParams }>(
    "/api/v1/hotels/:hotelId/ari/channel-rules/:ruleId",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = assertTenantHotelMatch(request, request.params.hotelId);
      const hotelRules = rulesByHotel.get(tenant.hotelId);
      const deleted = hotelRules?.delete(request.params.ruleId) ?? false;

      return reply.status(200).send({
        deleted,
        hotelId: tenant.hotelId,
        ruleId: request.params.ruleId,
      });
    },
  );

  // Master BAR rates: strictly scopes to request.tenant.hotelId and IGNORES any req.body.hotel_id
  app.put(
    "/api/v1/rates/master",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = requireTenant(request);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        MasterRateUpdateSchema,
      );

      return reply.status(200).send({
        updated: true,
        hotelId: tenant.hotelId,
        ratePlanId: parsed.ratePlanId,
        dateFrom: parsed.dateFrom,
        dateTo: parsed.dateTo,
        rateMinorUnits: parsed.rateMinorUnits,
      });
    },
  );

  app.get(
    "/api/v1/exports/csv",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = requireTenant(request);
      return reply
        .status(200)
        .header("content-type", "text/csv; charset=utf-8")
        .send(`hotel_id,exported_by\n${tenant.hotelId},${tenant.userId}\n`);
    },
  );

  app.get(
    "/api/v1/exports/pdf",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = requireTenant(request);
      return reply.status(200).send({
        format: "pdf",
        hotelId: tenant.hotelId,
        exportedBy: tenant.userId,
      });
    },
  );

  app.get(
    "/api/v1/revenue/summary",
    { preHandler: managerOrOwnerGuard },
    async (request, reply) => {
      const tenant = requireTenant(request);
      return reply.status(200).send({
        hotelId: tenant.hotelId,
        totalRevenueMinorUnits: "0",
        currency: "INR",
      });
    },
  );
}
