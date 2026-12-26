import { Effect, Option, Schema } from "effect";
import { gitHubFailure, type GitHubFailure } from "./failure";

/**
 * Generates an ephemeral Ed25519 SSH keypair in WebCrypto and encodes it in OpenSSH wire format
 * (RFC 8709 for `ssh-ed25519` public keys and OpenSSH `PROTOCOL.key` for unencrypted private keys).
 */

export interface SshKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

const KEY_TYPE = "ssh-ed25519";
const AUTH_MAGIC = "openssh-key-v1\0";
const CIPHER_BLOCK_BYTES = 8;
const PEM_LINE_WIDTH = 70;
const ED25519_KEY_BYTES = 32;

const Ed25519PrivateJwk = Schema.Struct({
  kty: Schema.Literal("OKP"),
  crv: Schema.Literal("Ed25519"),
  d: Schema.String,
  x: Schema.String,
});

const encoder = new TextEncoder();

const utf8 = (text: string): Uint8Array => encoder.encode(text);

const uint32 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, false);
  return bytes;
};

const sshString = (bytes: Uint8Array): Uint8Array => concat([uint32(bytes.byteLength), bytes]);

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64Url = (encoded: string): Option.Option<Uint8Array> => {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const remainder = normalized.length % 4;
  if (remainder === 1) return Option.none();
  const padded = remainder === 0 ? normalized : normalized + "=".repeat(4 - remainder);
  return Option.liftThrowable(() => {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  })();
};

const wrapLines = (text: string, width: number): string => {
  const lines: Array<string> = [];
  for (let offset = 0; offset < text.length; offset += width) lines.push(text.slice(offset, offset + width));
  return lines.join("\n");
};

const randomCheckInt = (): number => {
  const words = new Uint32Array(1);
  crypto.getRandomValues(words);
  return Option.getOrElse(Option.fromUndefinedOr(words[0]), () => 0);
};

/** Encodes raw 32-byte Ed25519 seed and public key bytes into OpenSSH public and private key strings. */
export function encodeEd25519OpenSsh(input: {
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly comment: string;
  readonly maybeCheckInt: Option.Option<number>;
}): SshKeyPair {
  const { seed, publicKey, comment } = input;
  const check = Option.getOrElse(input.maybeCheckInt, randomCheckInt);
  const keyTypeBytes = utf8(KEY_TYPE);
  const publicBlob = concat([sshString(keyTypeBytes), sshString(publicKey)]);
  const publicLine = comment === "" ? `${KEY_TYPE} ${toBase64(publicBlob)}` : `${KEY_TYPE} ${toBase64(publicBlob)} ${comment}`;

  const privateUnpadded = concat([
    uint32(check),
    uint32(check),
    sshString(keyTypeBytes),
    sshString(publicKey),
    sshString(concat([seed, publicKey])),
    sshString(utf8(comment)),
  ]);
  const padLength = (CIPHER_BLOCK_BYTES - (privateUnpadded.byteLength % CIPHER_BLOCK_BYTES)) % CIPHER_BLOCK_BYTES;
  const padding = new Uint8Array(padLength);
  for (let index = 0; index < padLength; index += 1) padding[index] = index + 1;
  const privateBlock = concat([privateUnpadded, padding]);

  const container = concat([
    utf8(AUTH_MAGIC),
    sshString(utf8("none")),
    sshString(utf8("none")),
    sshString(new Uint8Array(0)),
    uint32(1),
    sshString(publicBlob),
    sshString(privateBlock),
  ]);
  const privateKey = `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapLines(toBase64(container), PEM_LINE_WIDTH)}\n-----END OPENSSH PRIVATE KEY-----\n`;
  return { publicKey: publicLine, privateKey };
}

/** Generates a fresh Ed25519 SSH keypair formatted for GitHub deploy keys and OpenSSH `git`. */
export function* generateEd25519KeyPair(comment: string): Effect.fn.Return<SshKeyPair, GitHubFailure> {
  const pair = yield* Effect.tryPromise({
    try: () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]),
    catch: () => gitHubFailure("This runtime could not generate an Ed25519 SSH deploy key"),
  });
  if (!("privateKey" in pair)) return yield* gitHubFailure("Ed25519 key generation did not produce a key pair");
  const rawJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", pair.privateKey),
    catch: () => gitHubFailure("Could not export the generated Ed25519 deploy key"),
  });
  const maybeJwk = Schema.decodeUnknownOption(Ed25519PrivateJwk)(rawJwk);
  if (Option.isNone(maybeJwk)) return yield* gitHubFailure("Generated Ed25519 key did not match the expected JWK shape");
  const maybeSeed = Option.filter(fromBase64Url(maybeJwk.value.d), (bytes) => bytes.byteLength === ED25519_KEY_BYTES);
  const maybePublic = Option.filter(fromBase64Url(maybeJwk.value.x), (bytes) => bytes.byteLength === ED25519_KEY_BYTES);
  if (Option.isNone(maybeSeed) || Option.isNone(maybePublic)) {
    return yield* gitHubFailure("Generated Ed25519 key bytes had an unexpected length");
  }
  return encodeEd25519OpenSsh({ seed: maybeSeed.value, publicKey: maybePublic.value, comment, maybeCheckInt: Option.none() });
}
