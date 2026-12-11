import {
  randomBytes,
  type ScryptOptions,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { ValidationError } from "../errors.js";

const SCRYPT_SCHEME = "scrypt" as const;
const DEFAULT_SCRYPT_N = 16_384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const SALT_BYTE_LENGTH = 16;
const DERIVED_KEY_LENGTH = 64;
const HEX_EVEN_REGEX = /^(?:[0-9a-fA-F]{2})+$/;

function deriveScryptKey(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err !== null) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/**
 * Hashes a plaintext password with Node's built-in `crypto.scrypt` using a fresh
 * 16-byte random salt (N=16384, r=8, p=1, keylen=64).
 *
 * Output format: `scrypt$16384$8$1$<saltHex>$<derivedKeyHex>`
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length === 0) {
    throw new ValidationError("Password must be a non-empty string", {
      password: ["Password is required"],
    });
  }

  const salt = randomBytes(SALT_BYTE_LENGTH);
  const derived = await deriveScryptKey(password, salt, DERIVED_KEY_LENGTH, {
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
  });

  return `${SCRYPT_SCHEME}$${DEFAULT_SCRYPT_N}$${DEFAULT_SCRYPT_R}$${DEFAULT_SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt` hash string using
 * length-checked `crypto.timingSafeEqual`.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    typeof storedHash !== "string" ||
    storedHash.length === 0
  ) {
    return false;
  }

  const parts = storedHash.split("$");
  if (parts.length !== 6) {
    return false;
  }

  const [scheme, rawN, rawR, rawP, saltHex, hashHex] = parts;
  if (
    scheme !== SCRYPT_SCHEME ||
    rawN === undefined ||
    rawR === undefined ||
    rawP === undefined ||
    saltHex === undefined ||
    hashHex === undefined ||
    !HEX_EVEN_REGEX.test(saltHex) ||
    !HEX_EVEN_REGEX.test(hashHex)
  ) {
    return false;
  }

  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);

  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    N > 1_048_576 ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 64 ||
    p < 1 ||
    p > 16
  ) {
    return false;
  }

  const saltBuf = Buffer.from(saltHex, "hex");
  const expectedBuf = Buffer.from(hashHex, "hex");
  if (saltBuf.length === 0 || expectedBuf.length === 0) {
    return false;
  }

  const derivedBuf = await deriveScryptKey(
    password,
    saltBuf,
    expectedBuf.length,
    { N, r, p },
  );

  if (derivedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(derivedBuf, expectedBuf);
}
