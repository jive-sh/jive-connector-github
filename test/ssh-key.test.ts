import { describe, expect, test } from "bun:test";
import { chmod, mkdir, rm } from "node:fs/promises";
import { Effect, Option } from "effect";
import { encodeEd25519OpenSsh, generateEd25519KeyPair } from "../src/component/github/sshKey";

/** Verifies generated Ed25519 keys match OpenSSH wire format using real `ssh-keygen`. */

async function verifyWithSshKeygen(input: { readonly privateKey: string; readonly publicKey: string; readonly name: string }) {
  const root = `${import.meta.dir}/../node_modules/.cache/ssh-key-test`;
  const keyPath = `${root}/${input.name}-${crypto.randomUUID()}`;
  await mkdir(root, { recursive: true });
  await Bun.write(keyPath, input.privateKey);
  await chmod(keyPath, 0o600);
  try {
    const derive = Bun.spawn(["ssh-keygen", "-y", "-P", "", "-f", keyPath], { stdout: "pipe", stderr: "pipe" });
    const [deriveCode, derivedStdout, deriveStderr] = await Promise.all([
      derive.exited,
      new Response(derive.stdout).text(),
      new Response(derive.stderr).text(),
    ]);
    expect({ deriveCode, deriveStderr }).toEqual({ deriveCode: 0, deriveStderr: "" });
    expect(derivedStdout.trim()).toBe(input.publicKey.trim());

    const fingerprint = Bun.spawn(["ssh-keygen", "-lf", keyPath], { stdout: "pipe", stderr: "pipe" });
    const [fpCode, fpStdout, fpStderr] = await Promise.all([
      fingerprint.exited,
      new Response(fingerprint.stdout).text(),
      new Response(fingerprint.stderr).text(),
    ]);
    expect({ fpCode, fpStderr }).toEqual({ fpCode: 0, fpStderr: "" });
    expect(fpStdout).toContain("256 SHA256:");
    expect(fpStdout).toContain("(ED25519)");
  } finally {
    await rm(keyPath, { force: true });
  }
}

const generate = (comment: string) => Effect.runPromise(Effect.gen(() => generateEd25519KeyPair(comment)));

describe("Ed25519 OpenSSH deploy key encoding", () => {
  test("generated keypair is accepted by ssh-keygen and derived public key matches uploaded public key byte-for-byte", async () => {
    const first = await generate("jive-pages-deploy:2026-12-26T17:00:00.000Z");
    const second = await generate("jive-pages-deploy:2026-12-26T17:00:00.000Z");
    expect(first.privateKey).not.toBe(second.privateKey);
    expect(first.publicKey).not.toBe(second.publicKey);
    expect(first.publicKey).toStartWith("ssh-ed25519 ");
    expect(first.privateKey).toStartWith("-----BEGIN OPENSSH PRIVATE KEY-----\n");
    expect(first.privateKey).toEndWith("\n-----END OPENSSH PRIVATE KEY-----\n");
    await verifyWithSshKeygen({ ...first, name: "generated" });
  });

  test("handles every block-padding remainder (0..7) cleanly with real ssh-keygen", async () => {
    const generated = await generate("");
    // Verify empty comment plus every comment length modulo 8.
    await verifyWithSshKeygen({ ...generated, name: "empty-comment" });
    for (let length = 0; length < 8; length += 1) {
      const comment = "c".repeat(length);
      const pair = await generate(comment);
      await verifyWithSshKeygen({ ...pair, name: `pad-${length}` });
    }
  });

  test("deterministic encoder outputs exact OpenSSH format without trailing spaces for empty comment", async () => {
    const seed = new Uint8Array(32).fill(7);
    const publicKey = new Uint8Array(32).fill(9);
    const pair = encodeEd25519OpenSsh({ seed, publicKey, comment: "", maybeCheckInt: Option.some(0x01020304) });
    expect(pair.publicKey.split(" ")).toHaveLength(2);
    expect(pair.privateKey).toContain("-----BEGIN OPENSSH PRIVATE KEY-----");
  });
});
