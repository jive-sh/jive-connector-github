import { Effect, Option, Result, pipe } from "effect";
import { Base64, Base64Url } from "effect/encoding";
import { gitHubFailure, type GitHubFailure } from "./failure";

/** The shared Jive GitHub App metadata (`https://github.com/apps/clanker-jive`). */
export const GITHUB_APP_DEFAULT_ID = "4617825";
export const GITHUB_APP_SLUG = "clanker-jive";
export const GITHUB_APP_BOT_LOGIN = "clanker-jive[bot]";
export const GITHUB_APP_INSTALL_URL = "https://github.com/apps/clanker-jive/installations/new";

/** GitHub allows App JWTs up to 10 minutes; 9 minutes plus 60s clock-skew backdate stays safely within limits. */
const JWT_CLOCK_SKEW_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;

export interface GitHubAppConfig {
  readonly appId: string;
  readonly privateKey: string;
}

/**
 * 1-method port for signing short-lived RS256 GitHub App JWTs, keeping PEM/Web Crypto behind a clean boundary so
 * non-exportable KMS signers can replace raw PEM custody without touching callers.
 */
export interface GitHubAppJwtSigner {
  readonly signJwt: (nowMs: number) => Effect.Effect<string, GitHubFailure>;
}

/** Reads `GITHUB_APP_ID` (default `"4617825"`) and `GITHUB_APP_PRIVATE_KEY` from component environment variables. */
export const readGitHubAppConfigFromEnv = (): Option.Option<GitHubAppConfig> => {
  const maybePrivateKey = Option.filter(
    Option.map(Option.fromUndefinedOr(process.env["GITHUB_APP_PRIVATE_KEY"]), (value) => value.trim()),
    (value) => value.length > 0,
  );
  if (Option.isNone(maybePrivateKey)) return Option.none();
  const appId = Option.getOrElse(
    Option.filter(
      Option.map(Option.fromUndefinedOr(process.env["GITHUB_APP_ID"]), (value) => value.trim()),
      (value) => value.length > 0,
    ),
    () => GITHUB_APP_DEFAULT_ID,
  );
  return Option.some({ appId, privateKey: maybePrivateKey.value });
};

/** Encodes a non-negative ASN.1 DER length. */
const derLength = (length: number): ReadonlyArray<number> => {
  if (length < 0x80) return [length];
  if (length < 0x100) return [0x81, length];
  if (length < 0x10000) return [0x82, (length >> 8) & 0xff, length & 0xff];
  return [0x83, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff];
};

const toArrayBufferBytes = (bytes: ReadonlyArray<number>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
};

const copyToArrayBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
};

/** ASN.1 DER `AlgorithmIdentifier` for `rsaEncryption` (OID 1.2.840.113549.1.1.1) with NULL parameters. */
const RSA_ALGORITHM_IDENTIFIER: ReadonlyArray<number> = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

/**
 * Wraps a PKCS#1 RSAPrivateKey DER buffer (`-----BEGIN RSA PRIVATE KEY-----`, which GitHub Apps download by default)
 * in a PKCS#8 `PrivateKeyInfo` envelope so Web Crypto `crypto.subtle.importKey("pkcs8", ...)` accepts it natively inside
 * Convex's V8 runtime with zero Node.js dependencies.
 */
export const wrapPkcs1InPkcs8 = (pkcs1: Uint8Array): Uint8Array<ArrayBuffer> => {
  const version: ReadonlyArray<number> = [0x02, 0x01, 0x00];
  const octetHeader: ReadonlyArray<number> = [0x04, ...derLength(pkcs1.byteLength)];
  const innerLength = version.length + RSA_ALGORITHM_IDENTIFIER.length + octetHeader.length + pkcs1.byteLength;
  const outerHeader: ReadonlyArray<number> = [0x30, ...derLength(innerLength)];
  const out = new Uint8Array(new ArrayBuffer(outerHeader.length + innerLength));
  let offset = 0;
  for (const part of [outerHeader, version, RSA_ALGORITHM_IDENTIFIER, octetHeader]) {
    out.set(part, offset);
    offset += part.length;
  }
  out.set(pkcs1, offset);
  return out;
};

const decodeBase64 = (text: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  const compact = text.replace(/\s+/g, "");
  if (compact.length === 0) return Option.none();
  const decoded = Base64.decode(compact);
  if (Result.isFailure(decoded)) return Option.none();
  return Option.some(copyToArrayBuffer(decoded.success));
};

type ParsedKeyMaterial =
  | { readonly format: "pkcs8"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly format: "pkcs1"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly format: "raw-der"; readonly bytes: Uint8Array<ArrayBuffer> };

const extractPemBody = (pem: string, label: string): Option.Option<string> => {
  const begin = `-----BEGIN ${label}-----`;
  const end = `-----END ${label}-----`;
  const start = pem.indexOf(begin);
  const finish = pem.indexOf(end);
  if (start === -1 || finish === -1 || finish <= start) return Option.none();
  return Option.some(pem.slice(start + begin.length, finish));
};

const parsePemOrBase64Key = (raw: string): Option.Option<ParsedKeyMaterial> => {
  const normalized = raw.trim().replaceAll("\\n", "\n");
  if (normalized.length === 0) return Option.none();
  const maybePkcs8 = Option.flatMap(extractPemBody(normalized, "PRIVATE KEY"), decodeBase64);
  if (Option.isSome(maybePkcs8)) return Option.some({ format: "pkcs8", bytes: maybePkcs8.value });
  const maybePkcs1 = Option.flatMap(extractPemBody(normalized, "RSA PRIVATE KEY"), decodeBase64);
  if (Option.isSome(maybePkcs1)) return Option.some({ format: "pkcs1", bytes: maybePkcs1.value });
  if (normalized.includes("-----BEGIN")) return Option.none();
  // Single-line base64-encoded PEM (common for Convex env vars) or raw DER.
  const maybeDecoded = decodeBase64(normalized);
  if (Option.isNone(maybeDecoded)) return Option.none();
  const asText = new TextDecoder().decode(maybeDecoded.value).trim().replaceAll("\\n", "\n");
  if (asText.includes("-----BEGIN")) {
    const maybeWrappedPkcs8 = Option.flatMap(extractPemBody(asText, "PRIVATE KEY"), decodeBase64);
    if (Option.isSome(maybeWrappedPkcs8)) return Option.some({ format: "pkcs8", bytes: maybeWrappedPkcs8.value });
    const maybeWrappedPkcs1 = Option.flatMap(extractPemBody(asText, "RSA PRIVATE KEY"), decodeBase64);
    if (Option.isSome(maybeWrappedPkcs1)) return Option.some({ format: "pkcs1", bytes: maybeWrappedPkcs1.value });
    return Option.none();
  }
  return Option.some({ format: "raw-der", bytes: maybeDecoded.value });
};

const importPkcs8Key = (pkcs8: Uint8Array<ArrayBuffer>): Effect.Effect<CryptoKey, GitHubFailure> =>
  Effect.tryPromise({
    try: () => crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]),
    catch: () => gitHubFailure("GITHUB_APP_PRIVATE_KEY is not a usable RSA private key."),
  });

const wrapPem = (label: string, derBytes: Uint8Array): string => {
  const b64 = Base64.encode(derBytes);
  const lines: Array<string> = [];
  for (let offset = 0; offset < b64.length; offset += 64) {
    lines.push(b64.slice(offset, offset + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
};

/**
 * Normalizes and validates a GitHub App RSA private key (PKCS#8 PEM, PKCS#1 PEM, `\n`-escaped single-line PEM, or
 * base64-encoded PEM/DER) via Web Crypto RS256 `importKey`, returning canonical PEM text suitable for sealed storage.
 */
export const normalizeGitHubAppPrivateKeyPem = (raw: string): Effect.Effect<string, GitHubFailure> =>
  Effect.gen(function* () {
    const maybeParsed = parsePemOrBase64Key(raw);
    if (Option.isNone(maybeParsed)) {
      return yield* gitHubFailure("GitHub App private key is not a valid PEM or base64-encoded RSA private key.");
    }
    const parsed = maybeParsed.value;
    if (parsed.format === "pkcs8") {
      yield* importPkcs8Key(parsed.bytes);
      return wrapPem("PRIVATE KEY", parsed.bytes);
    }
    if (parsed.format === "pkcs1") {
      yield* importPkcs8Key(wrapPkcs1InPkcs8(parsed.bytes));
      return wrapPem("RSA PRIVATE KEY", parsed.bytes);
    }
    return yield* pipe(
      importPkcs8Key(parsed.bytes),
      Effect.map(() => wrapPem("PRIVATE KEY", parsed.bytes)),
      Effect.catch(() =>
        pipe(
          importPkcs8Key(wrapPkcs1InPkcs8(parsed.bytes)),
          Effect.map(() => wrapPem("RSA PRIVATE KEY", parsed.bytes)),
        ),
      ),
    );
  });

/** Imports a GitHub App RSA private key (PKCS#8 PEM, PKCS#1 PEM, or single-line base64 PEM/DER) via Web Crypto. */
export const importGitHubAppPrivateKey = (raw: string): Effect.Effect<CryptoKey, GitHubFailure> =>
  Effect.gen(function* () {
    const maybeParsed = parsePemOrBase64Key(raw);
    if (Option.isNone(maybeParsed)) {
      return yield* gitHubFailure("GITHUB_APP_PRIVATE_KEY is not a valid PEM or base64-encoded RSA private key.");
    }
    const parsed = maybeParsed.value;
    if (parsed.format === "pkcs8") return yield* importPkcs8Key(parsed.bytes);
    if (parsed.format === "pkcs1") return yield* importPkcs8Key(wrapPkcs1InPkcs8(parsed.bytes));
    return yield* pipe(
      importPkcs8Key(parsed.bytes),
      Effect.catch(() => importPkcs8Key(wrapPkcs1InPkcs8(parsed.bytes))),
    );
  });

const utf8Bytes = (text: string): Uint8Array<ArrayBuffer> => toArrayBufferBytes(Array.from(new TextEncoder().encode(text)));

/**
 * Signs a short-lived RS256 GitHub App JWT (`iss`, `iat`, `exp`) using Web Crypto `crypto.subtle`, compatible with
 * standard Convex V8 actions and Bun/Node runtimes.
 */
export const signGitHubAppJwt = (input: {
  readonly appId: string;
  readonly privateKey: string;
  readonly nowMs: number;
}): Effect.Effect<string, GitHubFailure> =>
  Effect.gen(function* () {
    const appId = input.appId.trim();
    if (appId.length === 0) return yield* gitHubFailure("GITHUB_APP_ID must be non-empty.");
    const key = yield* importGitHubAppPrivateKey(input.privateKey);
    const nowSeconds = Math.floor(input.nowMs / 1000);
    const header = Base64Url.encode(utf8Bytes(JSON.stringify({ alg: "RS256", typ: "JWT" })));
    const payload = Base64Url.encode(
      utf8Bytes(
        JSON.stringify({
          iat: nowSeconds - JWT_CLOCK_SKEW_SECONDS,
          exp: nowSeconds + JWT_LIFETIME_SECONDS,
          iss: appId,
        }),
      ),
    );
    const signingInput = `${header}.${payload}`;
    const signatureBuffer = yield* Effect.tryPromise({
      try: () => crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, utf8Bytes(signingInput)),
      catch: () => gitHubFailure("Failed to sign the GitHub App JWT."),
    });
    const signature = Base64Url.encode(new Uint8Array(signatureBuffer));
    return `${signingInput}.${signature}`;
  });

/** Creates a `GitHubAppJwtSigner` backed by a PEM or base64-encoded RSA private key via Web Crypto RS256. */
export const createPemGitHubAppJwtSigner = (appId: string, privateKeyPem: string): GitHubAppJwtSigner => ({
  signJwt: (nowMs: number) => signGitHubAppJwt({ appId, privateKey: privateKeyPem, nowMs }),
});
