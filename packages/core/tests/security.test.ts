import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../src/errors.js";
import * as rootCore from "../src/index.js";
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
} from "../src/server.js";

const MASTER_KEY_HEX =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function flipHexByte(hex: string, byteIndex = 0): string {
  const buf = Buffer.from(hex, "hex");
  const current = buf[byteIndex];
  if (current === undefined) {
    throw new Error("Byte index out of range");
  }
  buf[byteIndex] = current ^ 0x01;
  return buf.toString("hex");
}

describe("@proffkit/core/server AES-256-GCM encryption vault", () => {
  it("encrypts and decrypts secrets with 64-hex-char string or 32-byte Buffer master key", () => {
    const plaintext = "channex_live_api_key_🇮🇳_secret_payload_12345";

    const encryptedWithHex = encryptSecret(plaintext, MASTER_KEY_HEX);
    expect(decryptSecret(encryptedWithHex, MASTER_KEY_HEX)).toBe(plaintext);

    const keyBuffer = Buffer.from(MASTER_KEY_HEX, "hex");
    expect(decryptSecret(encryptedWithHex, keyBuffer)).toBe(plaintext);

    const encryptedWithBuffer = encryptSecret(plaintext, keyBuffer);
    expect(decryptSecret(encryptedWithBuffer, MASTER_KEY_HEX)).toBe(plaintext);

    // Empty string roundtrip
    const emptyCipher = encryptSecret("", MASTER_KEY_HEX);
    expect(decryptSecret(emptyCipher, MASTER_KEY_HEX)).toBe("");
  });

  it("generates a fresh random 12-byte IV on every call (never reuses IV)", () => {
    const first = encryptSecret("same-secret", MASTER_KEY_HEX);
    const second = encryptSecret("same-secret", MASTER_KEY_HEX);

    expect(first).not.toBe(second);

    const [iv1, tag1] = first.split(":");
    const [iv2, tag2] = second.split(":");
    expect(iv1).toHaveLength(24); // 12 bytes hex
    expect(iv2).toHaveLength(24);
    expect(tag1).toHaveLength(32); // 16 bytes hex
    expect(tag2).toHaveLength(32);
    expect(iv1).not.toBe(iv2);
  });

  it("throws on any 1-byte tamper of IV, authTag, or ciphertext, or wrong master key", () => {
    const encrypted = encryptSecret("top-secret-payment-key", MASTER_KEY_HEX);
    const [ivHex, authTagHex, cipherHex] = encrypted.split(":");
    if (
      ivHex === undefined ||
      authTagHex === undefined ||
      cipherHex === undefined
    ) {
      throw new Error("Expected 3 parts");
    }

    const tamperedIv = `${flipHexByte(ivHex, 0)}:${authTagHex}:${cipherHex}`;
    const tamperedTag = `${ivHex}:${flipHexByte(authTagHex, 0)}:${cipherHex}`;
    const tamperedCipher = `${ivHex}:${authTagHex}:${flipHexByte(cipherHex, 0)}`;
    const wrongKey = randomBytes(32).toString("hex");

    expect(() => decryptSecret(tamperedIv, MASTER_KEY_HEX)).toThrow(
      ValidationError,
    );
    expect(() => decryptSecret(tamperedTag, MASTER_KEY_HEX)).toThrow(
      ValidationError,
    );
    expect(() => decryptSecret(tamperedCipher, MASTER_KEY_HEX)).toThrow(
      ValidationError,
    );
    expect(() => decryptSecret(encrypted, wrongKey)).toThrow(ValidationError);
  });

  it("rejects invalid master key lengths and malformed envelopes with ValidationError", () => {
    expect(() => encryptSecret("hello", "too-short")).toThrow(ValidationError);
    expect(() => encryptSecret("hello", "z".repeat(64))).toThrow(
      ValidationError,
    );
    expect(() => encryptSecret("hello", Buffer.alloc(16))).toThrow(
      ValidationError,
    );
    expect(() => encryptSecret("hello", Buffer.alloc(33))).toThrow(
      ValidationError,
    );

    expect(() => decryptSecret("", MASTER_KEY_HEX)).toThrow(ValidationError);
    expect(() => decryptSecret("only:two", MASTER_KEY_HEX)).toThrow(
      ValidationError,
    );
    expect(() => decryptSecret("aa:bb:cc", MASTER_KEY_HEX)).toThrow(
      ValidationError,
    );
  });
});

describe("@proffkit/core/server scrypt password hashing", () => {
  it("hashes passwords with unique random salts and verifies accurately", async () => {
    const hash1 = await hashPassword("Proffkit#2026!");
    const hash2 = await hashPassword("Proffkit#2026!");

    expect(hash1).not.toBe(hash2);
    expect(hash1.startsWith("scrypt$16384$8$1$")).toBe(true);

    expect(await verifyPassword("Proffkit#2026!", hash1)).toBe(true);
    expect(await verifyPassword("Proffkit#2026!", hash2)).toBe(true);
    expect(await verifyPassword("WrongPassword!", hash1)).toBe(false);
    expect(await verifyPassword("", hash1)).toBe(false);
    expect(await verifyPassword("Proffkit#2026!", "malformed-hash")).toBe(
      false,
    );
    expect(
      await verifyPassword("Proffkit#2026!", "scrypt$16384$8$1$abcd$1234"),
    ).toBe(false);
  });

  it("rejects empty password on hashPassword", async () => {
    await expect(hashPassword("")).rejects.toBeInstanceOf(ValidationError);
  });

  it("keeps vault and password helpers strictly isolated from @proffkit/core root export", () => {
    expect("encryptSecret" in rootCore).toBe(false);
    expect("decryptSecret" in rootCore).toBe(false);
    expect("hashPassword" in rootCore).toBe(false);
    expect("verifyPassword" in rootCore).toBe(false);
  });
});
