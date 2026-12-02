import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { deriveLocalEncryptedInstanceSecret } from "./local-encrypted-provider.js";

/**
 * Envelope encryption for third-party credentials: GitLab tokens now, and later
 * Plane, Zammad, Crisp, Microsoft and WhatsApp (docs/MULTITENANT_PLAN.md §5, §8).
 *
 * - Every value gets its own random 256-bit data key (DEK), which encrypts it with
 *   AES-256-GCM.
 * - The DEK is wrapped with AES-256-GCM by a key-encryption key (KEK). The local KEK
 *   is derived with HKDF from the instance master key (PAPERCLIP_SECRETS_MASTER_KEY or
 *   its key file) for this single purpose, so it is never the vault key itself.
 * - `kekId` names the KEK, so a future rotation (or an external KMS provider) can
 *   unwrap old envelopes while new ones use the new key.
 * - Additional authenticated data (`aad`) binds a ciphertext to its owner (for
 *   example company, user and instance). A blob copied onto another person's row
 *   fails to decrypt.
 */

export type CredentialEnvelope = {
  scheme: "envelope_v1";
  kekId: string;
  wrappedKey: { iv: string; tag: string; ciphertext: string };
  iv: string;
  tag: string;
  ciphertext: string;
};

export interface KeyEncryptionKey {
  readonly id: string;
  wrap(dek: Buffer): CredentialEnvelope["wrappedKey"];
  unwrap(wrapped: CredentialEnvelope["wrappedKey"]): Buffer;
}

export class CredentialDecryptionError extends Error {
  constructor(message = "Credential could not be decrypted") {
    super(message);
    this.name = "CredentialDecryptionError";
  }
}

const LOCAL_KEK_ID = "local:v1";

function gcmEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}

function gcmDecrypt(key: Buffer, part: { iv: string; tag: string; ciphertext: string }, aad?: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(part.iv, "base64"));
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(part.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(part.ciphertext, "base64")), decipher.final()]);
}

export function createStaticKek(id: string, key: Buffer): KeyEncryptionKey {
  if (key.length !== 32) throw new Error("A key-encryption key must be 32 bytes");
  const label = Buffer.from(`paperclip:kek:${id}`);
  return {
    id,
    wrap: (dek) => gcmEncrypt(key, dek, label),
    unwrap: (wrapped) => gcmDecrypt(key, wrapped, label),
  };
}

let localKek: KeyEncryptionKey | null = null;

/** The local KEK, derived from the instance master key for this purpose only. */
export function getLocalKek(): KeyEncryptionKey {
  localKek ??= createStaticKek(
    LOCAL_KEK_ID,
    Buffer.from(deriveLocalEncryptedInstanceSecret("credential-envelope-kek:v1"), "base64url"),
  );
  return localKek;
}

/** Test hook. */
export function resetLocalKekForTests(): void {
  localKek = null;
}

export function encryptCredential(
  plaintext: string,
  aad: string,
  kek: KeyEncryptionKey = getLocalKek(),
): CredentialEnvelope {
  const dek = randomBytes(32);
  try {
    const sealed = gcmEncrypt(dek, Buffer.from(plaintext, "utf8"), Buffer.from(aad, "utf8"));
    return { scheme: "envelope_v1", kekId: kek.id, wrappedKey: kek.wrap(dek), ...sealed };
  } finally {
    dek.fill(0);
  }
}

export function decryptCredential(
  envelope: unknown,
  aad: string,
  keks: readonly KeyEncryptionKey[] = [getLocalKek()],
): string {
  const value = envelope as Partial<CredentialEnvelope> | null;
  if (!value || value.scheme !== "envelope_v1" || !value.wrappedKey || !value.iv || !value.tag || !value.ciphertext) {
    throw new CredentialDecryptionError("Unknown credential format");
  }
  const kek = keks.find((candidate) => candidate.id === value.kekId);
  if (!kek) throw new CredentialDecryptionError(`No key-encryption key ${value.kekId} is configured`);
  let dek: Buffer | null = null;
  try {
    dek = kek.unwrap(value.wrappedKey);
    return gcmDecrypt(dek, { iv: value.iv, tag: value.tag, ciphertext: value.ciphertext }, Buffer.from(aad, "utf8")).toString("utf8");
  } catch (error) {
    if (error instanceof CredentialDecryptionError) throw error;
    throw new CredentialDecryptionError();
  } finally {
    dek?.fill(0);
  }
}

/** Last four characters, for display. Shorter tokens show nothing. */
export function credentialLast4(token: string): string {
  const trimmed = token.trim();
  return trimmed.length >= 12 ? trimmed.slice(-4) : "";
}
