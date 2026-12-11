import {
  CHANNEX_TAX_LOGICS,
  CHANNEX_TAX_TYPES,
} from "@proffkit/channex-client";
import {
  ForbiddenError,
  LICENSE_STATUSES,
  parseUntrustedJson,
  STAFF_ROLES,
  type StaffRole,
  type TenantContext,
  UnauthorizedError,
} from "@proffkit/core";
import type {
  FastifyInstance,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import { z } from "zod";
import {
  handleLicenseStatusChange,
  type LicenseStatusChangeDeps,
} from "../billing/channex-cutoff.js";
import { suspendHotel } from "../billing/suspend-hotel.js";
import {
  type AuditActorMetadata,
  assertProvisionAuthority,
  type ChannexProvisionService,
  type ProvisionHotelInput,
  type ProvisionTaxInput,
} from "../services/channex-provision.service.js";
import { requireRole } from "./middleware/require-role.js";

export type TenantResolver = (
  request: FastifyRequest,
) => TenantContext | undefined | Promise<TenantContext | undefined>;

export interface ProvisionRouteOptions {
  provisionService: ChannexProvisionService;
  resolveTenant?: TenantResolver;
  requireAuth?: preHandlerHookHandler;
  deactivateChannel?: LicenseStatusChangeDeps["deactivateChannel"];
  deactivateChannels?: LicenseStatusChangeDeps["deactivateChannels"];
}

interface HotelParams {
  hotelId: string;
}

interface RoomTypeParams extends HotelParams {
  roomTypeId: string;
}

interface RatePlanParams extends HotelParams {
  ratePlanId: string;
}

interface TaxParams extends HotelParams {
  taxId: string;
}

interface TaxSetParams extends HotelParams {
  taxSetId: string;
}

interface ForceQuery {
  force?: string | boolean;
}

const ProvisionFullBodySchema = z.object({
  property: z.record(z.unknown()),
  hotelPolicy: z.record(z.unknown()).optional(),
  taxes: z.array(z.record(z.unknown())).optional(),
  taxSets: z.array(z.record(z.unknown())).optional(),
  roomTypes: z.array(z.record(z.unknown())).optional(),
  ratePlans: z.array(z.record(z.unknown())).optional(),
  forceInitialAri: z.boolean().optional(),
});

const SaveTaxRuleBodySchema = z.object({
  taxId: z.string().trim().min(1, "taxId is required"),
  title: z.string().trim().min(1, "title is required"),
  logic: z.enum(CHANNEX_TAX_LOGICS),
  type: z.enum(CHANNEX_TAX_TYPES),
  rate: z
    .union([z.string(), z.number()])
    .transform((val) => (typeof val === "number" ? String(val) : val.trim())),
  currency: z.string().trim().nullable(),
  is_inclusive: z.boolean(),
  level: z.number().int().min(0),
  applicable_date_ranges: z
    .array(
      z.object({
        after: z.string(),
        before: z.string(),
      }),
    )
    .optional(),
  skip_nights: z.number().int().min(0).nullable().optional(),
  max_nights: z.number().int().min(1).nullable().optional(),
  taxZeroDisclaimerAccepted: z.boolean().optional(),
});

const LicenseStatusBodySchema = z.object({
  status: z.enum(LICENSE_STATUSES),
  reason: z.string().max(500).nullable().optional(),
  channelIds: z.array(z.string().trim().min(1)).optional(),
});

function readFirstHeader(
  request: FastifyRequest,
  names: ReadonlyArray<string>,
): string | undefined {
  for (const name of names) {
    const raw = request.headers[name];
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return undefined;
}

/**
 * Default Project I/02 header-based tenant resolver (upgraded to JWT + Redis in Project I/03).
 * Uses `request.tenant` if already attached by an upstream auth hook.
 */
export function defaultResolveTenant(
  request: FastifyRequest,
): TenantContext | undefined {
  if (request.tenant !== undefined) {
    return request.tenant;
  }

  const hotelId = readFirstHeader(request, ["x-hotel-id", "x-tenant-hotel-id"]);
  const userId = readFirstHeader(request, ["x-user-id", "x-tenant-user-id"]);
  const rawRole = readFirstHeader(request, [
    "x-user-role",
    "x-tenant-role",
    "x-staff-role",
  ]);

  if (hotelId === undefined || userId === undefined || rawRole === undefined) {
    return undefined;
  }

  const normalizedRole = rawRole.toUpperCase();
  if (!STAFF_ROLES.includes(normalizedRole as StaffRole)) {
    throw new ForbiddenError(`Unknown staff role "${rawRole}"`, {
      role: [`Allowed roles: ${STAFF_ROLES.join(", ")}`],
    });
  }

  const rawSessionVersion = readFirstHeader(request, [
    "x-session-version",
    "x-tenant-session-version",
  ]);
  let sessionVersion = 1;
  if (rawSessionVersion !== undefined) {
    const parsed = Number(rawSessionVersion);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new UnauthorizedError("Invalid x-session-version header");
    }
    sessionVersion = parsed;
  }

  return {
    hotelId,
    userId,
    role: normalizedRole as StaffRole,
    sessionVersion,
  };
}

function parseForceFlag(query: ForceQuery | undefined): boolean {
  if (query === undefined || query.force === undefined) {
    return false;
  }
  if (typeof query.force === "boolean") {
    return query.force;
  }
  return query.force.trim().toLowerCase() === "true";
}

function extractAuditMetadata(request: FastifyRequest): AuditActorMetadata {
  const userEmail =
    readFirstHeader(request, ["x-user-email", "x-tenant-email"]) ?? null;
  const ipAddress =
    typeof request.ip === "string" && request.ip.length > 0 ? request.ip : null;
  return { userEmail, ipAddress };
}

function createTenantGuard(
  resolveTenant: TenantResolver,
): preHandlerHookHandler {
  return async function provisionTenantPreHandler(request): Promise<void> {
    const tenant = await resolveTenant(request);
    if (tenant === undefined) {
      throw new UnauthorizedError(
        "Authenticated tenant context is required for provisioning routes",
      );
    }

    const params = request.params as Partial<HotelParams>;
    if (
      typeof params.hotelId !== "string" ||
      params.hotelId.trim().length === 0 ||
      tenant.hotelId !== params.hotelId
    ) {
      throw new ForbiddenError(
        "Authenticated tenant hotelId does not match target hotelId",
        {
          hotelId: ["Cross-tenant provisioning access is forbidden"],
        },
      );
    }

    request.tenant = tenant;
    // Block RECEPTIONIST immediately before body parsing on every provision route
    assertProvisionAuthority(tenant, {
      actionLabel: `${request.method} ${request.url}`,
    });
  };
}

function requireAttachedTenant(request: FastifyRequest): TenantContext {
  if (request.tenant === undefined) {
    throw new UnauthorizedError("Authenticated tenant context is missing");
  }
  return request.tenant;
}

/**
 * Registers `/api/v1/hotels/:hotelId/provision/*` endpoints on Fastify.
 */
export function registerProvisionRoutes(
  app: FastifyInstance,
  options: ProvisionRouteOptions,
): void {
  const resolveTenant = options.resolveTenant ?? defaultResolveTenant;
  const tenantGuard = createTenantGuard(resolveTenant);
  const routePreHandlers: preHandlerHookHandler[] =
    options.requireAuth !== undefined
      ? [options.requireAuth, requireRole(["OWNER", "MANAGER"]), tenantGuard]
      : [tenantGuard];
  const service = options.provisionService;

  app.post<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/provision/full",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        ProvisionFullBodySchema,
      );
      const result = await service.provisionHotel(
        tenant,
        parsed as unknown as ProvisionHotelInput,
        extractAuditMetadata(request),
      );
      return reply.status(200).send(result);
    },
  );

  app.post<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/provision/taxes",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        SaveTaxRuleBodySchema,
      );
      const result = await service.saveTaxRule(
        tenant,
        parsed as ProvisionTaxInput,
        extractAuditMetadata(request),
      );
      return reply.status(200).send(result);
    },
  );

  app.delete<{ Params: RoomTypeParams; Querystring: ForceQuery }>(
    "/api/v1/hotels/:hotelId/provision/room-types/:roomTypeId",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const force = parseForceFlag(request.query);
      const result = await service.deleteRoomType(
        tenant,
        request.params.roomTypeId,
        { force },
      );
      return reply.status(200).send(result);
    },
  );

  app.delete<{ Params: RatePlanParams; Querystring: ForceQuery }>(
    "/api/v1/hotels/:hotelId/provision/rate-plans/:ratePlanId",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const force = parseForceFlag(request.query);
      const result = await service.deleteRatePlan(
        tenant,
        request.params.ratePlanId,
        { force },
      );
      return reply.status(200).send(result);
    },
  );

  app.delete<{ Params: TaxParams }>(
    "/api/v1/hotels/:hotelId/provision/taxes/:taxId",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const result = await service.deleteTax(tenant, request.params.taxId);
      return reply.status(200).send(result);
    },
  );

  app.delete<{ Params: TaxSetParams }>(
    "/api/v1/hotels/:hotelId/provision/tax-sets/:taxSetId",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const result = await service.deleteTaxSet(
        tenant,
        request.params.taxSetId,
      );
      return reply.status(200).send(result);
    },
  );

  app.post<{ Params: HotelParams }>(
    "/api/v1/hotels/:hotelId/provision/license-status",
    { preHandler: routePreHandlers },
    async (request, reply) => {
      const tenant = requireAttachedTenant(request);
      const parsed = parseUntrustedJson(
        request.body as unknown,
        LicenseStatusBodySchema,
      );
      const cutoffDeps: LicenseStatusChangeDeps = {
        store: service.getStateStore(),
        client: service.getChannexClient(),
        ...(parsed.channelIds !== undefined
          ? { channelIds: parsed.channelIds }
          : {}),
        ...(options.deactivateChannel !== undefined
          ? { deactivateChannel: options.deactivateChannel }
          : {}),
        ...(options.deactivateChannels !== undefined
          ? { deactivateChannels: options.deactivateChannels }
          : {}),
      };

      if (parsed.status === "SUSPENDED") {
        const suspended = await suspendHotel(tenant, {
          ...cutoffDeps,
          reason: parsed.reason ?? null,
        });
        return reply.status(200).send(suspended);
      }

      const result = await handleLicenseStatusChange(
        tenant,
        parsed.status,
        cutoffDeps,
      );
      return reply.status(200).send(result);
    },
  );
}
