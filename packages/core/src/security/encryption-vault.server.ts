import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ValidationError } from "../errors.js";

const AES_256_GCM_ALGORITHM = "aes-256-gcm" as const;
const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const HEX_KEY_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_EVEN_REGEX = /^(?:[0-9a-fA-F]{2})*$/;

function parseMasterKey(masterKey: string | Buffer): Buffer {
  if (Buffer.isBuffer(masterKey)) {
    if (masterKey.length !== KEY_BYTE_LENGTH) {
      throw new ValidationError(
        "Master encryption key must be exactly 32 bytes",
        {
          masterKey: [
            `Expected ${KEY_BYTE_LENGTH}-byte Buffer, received ${masterKey.length} bytes`,
          ],
        },
      );
    }
    return masterKey;
  }

  if (typeof masterKey !== "string" || !HEX_KEY_REGEX.test(masterKey)) {
    throw new ValidationError(
      "Master encryption key must be a 64-character hex string (32 bytes) or 32-byte Buffer",
      {
        masterKey: [
          "Expected 64 hex characters (32 bytes) or a 32-byte Buffer",
        ],
      },
    );
  }

  return Buffer.from(masterKey, "hex");
}

/**
 * Encrypts a UTF-8 plaintext secret using AES-256-GCM with a fresh random 12-byte IV.
 *
 * Output format: `ivHex:authTagHex:ciphertextHex`
 * - `ivHex`: 24 lowercase hex characters (12 bytes)
 * - `authTagHex`: 32 lowercase hex characters (16 bytes)
 * - `ciphertextHex`: lowercase hex encoded ciphertext bytes
 */
export function encryptSecret(
  plaintext: string,
  masterKey: string | Buffer,
): string {
  if (typeof plaintext !== "string") {
    throw new ValidationError("Plaintext must be a string", {
      plaintext: ["Expected string"],
    });
  }

  const keyBuf = parseMasterKey(masterKey);
  const iv = randomBytes(IV_BYTE_LENGTH);
  const cipher = createCipheriv(AES_256_GCM_ALGORITHM, keyBuf, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts an `ivHex:authTagHex:ciphertextHex` AES-256-GCM payload produced by `encryptSecret`.
 * Throws `ValidationError` on malformed input, invalid key length, or any 1-byte tamper
 * of the IV, authTag, or ciphertext.
 */
export function decryptSecret(
  ciphertext: string,
  masterKey: string | Buffer,
): string {
  if (typeof ciphertext !== "string" || ciphertext.length === 0) {
    throw new ValidationError("Ciphertext must be a non-empty string", {
      ciphertext: ["Expected iv:authTag:ciphertext format"],
    });
  }

  const keyBuf = parseMasterKey(masterKey);
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new ValidationError("Malformed ciphertext envelope", {
      ciphertext: [
        "Expected strictly 3 colon-separated parts: iv:authTag:ciphertext",
      ],
    });
  }

  const [ivHex, authTagHex, encryptedHex] = parts;
  if (
    ivHex === undefined ||
    authTagHex === undefined ||
    encryptedHex === undefined ||
    ivHex.length !== IV_BYTE_LENGTH * 2 ||
    !HEX_EVEN_REGEX.test(ivHex) ||
    authTagHex.length !== AUTH_TAG_BYTE_LENGTH * 2 ||
    !HEX_EVEN_REGEX.test(authTagHex) ||
    !HEX_EVEN_REGEX.test(encryptedHex)
  ) {
    throw new ValidationError("Malformed ciphertext envelope encoding", {
      ciphertext: [
        "IV must be 12 bytes hex, authTag must be 16 bytes hex, and ciphertext must be valid hex",
      ],
    });
  }

  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const encrypted = Buffer.from(encryptedHex, "hex");

  try {
    const decipher = createDecipheriv(AES_256_GCM_ALGORITHM, keyBuf, iv, {
      authTagLength: AUTH_TAG_BYTE_LENGTH,
    });
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    throw new ValidationError(
      "Failed to decrypt secret: authentication tag verification failed",
      {
        ciphertext: ["Ciphertext, IV, authTag, or master key is invalid"],
      },
      "DECRYPTION_FAILED",
    );
  }
}
