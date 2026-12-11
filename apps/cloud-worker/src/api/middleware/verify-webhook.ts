import { createHmac, timingSafeEqual } from "node:crypto";
import { UnauthorizedError } from "@proffkit/core";
import type { FastifyRequest, preHandlerHookHandler } from "fastify";

export const DEFAULT_WEBHOOK_MAX_SKEW_SECONDS = 300; // ±5 minutes replay shield

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

function toBuffer(rawBody: Buffer | string): Buffer {
  return Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
}

function normalizeSecrets(secrets: string | readonly string[]): string[] {
  const rawList = typeof secrets === "string" ? secrets.split(",") : secrets;
  return rawList.map((s) => s.trim()).filter((s) => s.length > 0);
}

function readHeaderValue(
  request: FastifyRequest,
  headerName: string,
): string | undefined {
  const val = request.headers[headerName.toLowerCase()];
  if (typeof val === "string") {
    return val;
  }
  if (Array.isArray(val) && val.length > 0) {
    return val.join(",");
  }
  return undefined;
}

function timingSafeCompareStrings(
  candidate: string,
  expected: string,
): boolean {
  const candidateBuf = Buffer.from(candidate, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(candidateBuf, expectedBuf);
}

export function computeChannexHmacSignature(
  rawBody: Buffer | string,
  timestamp: string | number,
  secret: string,
): string {
  const tsString = String(timestamp).trim();
  const payload = Buffer.concat([
    Buffer.from(`${tsString}.`, "utf8"),
    toBuffer(rawBody),
  ]);
  return createHmac("sha256", secret)
    .update(payload)
    .digest("hex")
    .toLowerCase();
}

export interface ChannexHmacVerifyInput {
  rawBody: Buffer | string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  keysHeader?: string | undefined;
  secrets: string | readonly string[];
  nowSeconds?: number;
  maxSkewSeconds?: number;
}

export interface ChannexHmacVerifyResult {
  valid: true;
  timestampSeconds: number;
  matchedSignatureIndex: number;
  keysHeader?: string;
}

/**
 * Pure Channex dual-signature HMAC-SHA256 verifier.
 *
 * - Validates `x-hmac-timestamp` within `±300s` (replay shield).
 * - Computes `lowercase_hex(HMAC_SHA256(secret, "${timestamp}.${rawBody}"))`.
 * - Splits `x-hmac-signature-256` on `,` to support 1-2 active rotation signatures.
 * - Length-checks every buffer BEFORE calling `crypto.timingSafeEqual`.
 */
export function verifyChannexHmacSignature(
  input: ChannexHmacVerifyInput,
): ChannexHmacVerifyResult {
  const secretList = normalizeSecrets(input.secrets);
  if (secretList.length === 0) {
    throw new UnauthorizedError("Channex webhook secret is not configured");
  }

  const rawTs = input.timestampHeader?.trim();
  if (rawTs === undefined || !/^\d+$/.test(rawTs)) {
    throw new UnauthorizedError("Missing or invalid x-hmac-timestamp header");
  }

  const timestampSeconds = Number(rawTs);
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_WEBHOOK_MAX_SKEW_SECONDS;

  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > maxSkew
  ) {
    throw new UnauthorizedError(
      "Channex webhook timestamp is outside the allowed ±300s replay window",
    );
  }

  const rawSigHeader = input.signatureHeader?.trim();
  if (rawSigHeader === undefined || rawSigHeader.length === 0) {
    throw new UnauthorizedError("Missing x-hmac-signature-256 header");
  }

  const candidateSignatures = rawSigHeader
    .split(",")
    .map((sig) => sig.trim().toLowerCase())
    .filter((sig) => sig.length > 0);

  if (candidateSignatures.length === 0 || candidateSignatures.length > 2) {
    throw new UnauthorizedError("Invalid x-hmac-signature-256 header format");
  }

  for (const secret of secretList) {
    const expectedHex = computeChannexHmacSignature(
      input.rawBody,
      rawTs,
      secret,
    );

    for (let i = 0; i < candidateSignatures.length; i += 1) {
      const candidate = candidateSignatures[i];
      if (
        candidate !== undefined &&
        timingSafeCompareStrings(candidate, expectedHex)
      ) {
        return {
          valid: true,
          timestampSeconds,
          matchedSignatureIndex: i,
          ...(input.keysHeader !== undefined
            ? { keysHeader: input.keysHeader }
            : {}),
        };
      }
    }
  }

  throw new UnauthorizedError("Invalid Channex webhook HMAC signature");
}

export interface VerifyChannexHmacOptions {
  secret: string | readonly string[];
  nowSeconds?: () => number;
  maxSkewSeconds?: number;
}

/**
 * Fastify `preHandler` verifying Channex webhooks strictly against captured `request.rawBody`.
 */
export function verifyChannexHmac(
  options: VerifyChannexHmacOptions,
): preHandlerHookHandler {
  return async function verifyChannexHmacPreHandler(
    request: FastifyRequest,
  ): Promise<void> {
    if (request.rawBody === undefined) {
      throw new UnauthorizedError(
        "Raw request body is unavailable for Channex HMAC verification",
      );
    }

    verifyChannexHmacSignature({
      rawBody: request.rawBody,
      timestampHeader: readHeaderValue(request, "x-hmac-timestamp"),
      signatureHeader: readHeaderValue(request, "x-hmac-signature-256"),
      keysHeader: readHeaderValue(request, "x-hmac-keys-256"),
      secrets: options.secret,
      nowSeconds: options.nowSeconds?.(),
      maxSkewSeconds: options.maxSkewSeconds,
    });
  };
}

export function computeCashfreeHmacSignature(
  rawBody: Buffer | string,
  timestamp: string | number,
  secret: string,
): string {
  const tsString = String(timestamp).trim();
  const payload = Buffer.concat([
    Buffer.from(tsString, "utf8"),
    toBuffer(rawBody),
  ]);
  return createHmac("sha256", secret).update(payload).digest("base64");
}

export interface CashfreeHmacVerifyInput {
  rawBody: Buffer | string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secrets: string | readonly string[];
  nowSeconds?: number;
  maxSkewSeconds?: number;
}

/**
 * Pure Cashfree webhook verifier:
 * `base64(HMAC_SHA256(secret, timestamp + rawBody))`, ±300s replay check, length-checked `timingSafeEqual`.
 */
export function verifyCashfreeHmacSignature(input: CashfreeHmacVerifyInput): {
  valid: true;
  timestampSeconds: number;
} {
  const secretList = normalizeSecrets(input.secrets);
  if (secretList.length === 0) {
    throw new UnauthorizedError("Cashfree webhook secret is not configured");
  }

  const rawTs = input.timestampHeader?.trim();
  if (rawTs === undefined || !/^\d+$/.test(rawTs)) {
    throw new UnauthorizedError(
      "Missing or invalid Cashfree x-webhook-timestamp header",
    );
  }

  const parsedNum = Number(rawTs);
  // Cashfree timestamps may be Unix milliseconds (13 digits) or Unix seconds (10 digits)
  const timestampSeconds =
    parsedNum > 1_000_000_000_000 ? Math.floor(parsedNum / 1000) : parsedNum;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_WEBHOOK_MAX_SKEW_SECONDS;

  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > maxSkew
  ) {
    throw new UnauthorizedError(
      "Cashfree webhook timestamp is outside the allowed ±300s replay window",
    );
  }

  const candidate = input.signatureHeader?.trim();
  if (candidate === undefined || candidate.length === 0) {
    throw new UnauthorizedError("Missing Cashfree x-webhook-signature header");
  }

  for (const secret of secretList) {
    const expectedBase64 = computeCashfreeHmacSignature(
      input.rawBody,
      rawTs,
      secret,
    );
    if (timingSafeCompareStrings(candidate, expectedBase64)) {
      return { valid: true, timestampSeconds };
    }
  }

  throw new UnauthorizedError("Invalid Cashfree webhook HMAC signature");
}

export interface VerifyCashfreeHmacOptions {
  secret: string | readonly string[];
  nowSeconds?: () => number;
  maxSkewSeconds?: number;
}

export function verifyCashfreeHmac(
  options: VerifyCashfreeHmacOptions,
): preHandlerHookHandler {
  return async function verifyCashfreeHmacPreHandler(
    request: FastifyRequest,
  ): Promise<void> {
    if (request.rawBody === undefined) {
      throw new UnauthorizedError(
        "Raw request body is unavailable for Cashfree HMAC verification",
      );
    }

    verifyCashfreeHmacSignature({
      rawBody: request.rawBody,
      timestampHeader: readHeaderValue(request, "x-webhook-timestamp"),
      signatureHeader: readHeaderValue(request, "x-webhook-signature"),
      secrets: options.secret,
      nowSeconds: options.nowSeconds?.(),
      maxSkewSeconds: options.maxSkewSeconds,
    });
  };
}

export function computeRazorpayHmacSignature(
  rawBody: Buffer | string,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(toBuffer(rawBody))
    .digest("hex")
    .toLowerCase();
}

export interface RazorpayHmacVerifyInput {
  rawBody: Buffer | string;
  signatureHeader: string | undefined;
  secrets: string | readonly string[];
}

/**
 * Pure Razorpay webhook verifier:
 * `lowercase_hex(HMAC_SHA256(secret, rawBody))`, length-checked `timingSafeEqual`.
 */
export function verifyRazorpayHmacSignature(input: RazorpayHmacVerifyInput): {
  valid: true;
} {
  const secretList = normalizeSecrets(input.secrets);
  if (secretList.length === 0) {
    throw new UnauthorizedError("Razorpay webhook secret is not configured");
  }

  const candidate = input.signatureHeader?.trim().toLowerCase();
  if (candidate === undefined || candidate.length === 0) {
    throw new UnauthorizedError("Missing x-razorpay-signature header");
  }

  for (const secret of secretList) {
    const expectedHex = computeRazorpayHmacSignature(input.rawBody, secret);
    if (timingSafeCompareStrings(candidate, expectedHex)) {
      return { valid: true };
    }
  }

  throw new UnauthorizedError("Invalid Razorpay webhook HMAC signature");
}

export interface VerifyRazorpayHmacOptions {
  secret: string | readonly string[];
}

export function verifyRazorpayHmac(
  options: VerifyRazorpayHmacOptions,
): preHandlerHookHandler {
  return async function verifyRazorpayHmacPreHandler(
    request: FastifyRequest,
  ): Promise<void> {
    if (request.rawBody === undefined) {
      throw new UnauthorizedError(
        "Raw request body is unavailable for Razorpay HMAC verification",
      );
    }

    verifyRazorpayHmacSignature({
      rawBody: request.rawBody,
      signatureHeader: readHeaderValue(request, "x-razorpay-signature"),
      secrets: options.secret,
    });
  };
}
