import { describe, expect, test } from "bun:test";
import { packTar } from "modern-tar";
import { siteFiles } from "../src/component/github/pages/archive";

/** The reader by itself, over streams that arrive as a network may split them. */

const files = { "index.html": "<h1>docs</h1>", ".nojekyll": "", "a/b.js": "x".repeat(5000) };

async function archive(): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new TextEncoder();
  return Bun.gzipSync(await packTar(Object.entries(files).map(([name, text]) => ({ header: { name, size: bytes.encode(text).byteLength }, body: bytes.encode(text) })))) as Uint8Array<ArrayBuffer>;
}

/** The bytes in chunks of `size`, each given only when it is asked for, as a fetch's body does. */
const inChunks = (bytes: Uint8Array<ArrayBuffer>, size: number): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
};

async function read(stream: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for await (const file of siteFiles(stream)) found[file.path] = new TextDecoder().decode(file.bytes);
  return found;
}

describe("siteFiles", () => {
  for (const size of [1, 2, 3, 7, 10, 11, 64, 511, 4096]) {
    test(`reads an archive that arrives ${size} bytes at a time`, async () => {
      expect(await read(inChunks(await archive(), size))).toEqual(files);
    }, 4000);
  }

  test("reads one with empty chunks in it", async () => {
    const bytes = await archive();
    let offset = 0;
    let empty = true;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        empty = !empty;
        if (!empty) return controller.enqueue(new Uint8Array(0));
        if (offset >= bytes.byteLength) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + 50));
        offset += 50;
      },
    });
    expect(await read(stream)).toEqual(files);
  }, 4000);

  test("ends with the failure of a download that breaks off", async () => {
    const bytes = await archive();
    let given = false;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        if (given) return controller.error(new Error("connection reset"));
        given = true;
        controller.enqueue(bytes.slice(0, 100));
      },
    });
    await expect(read(stream)).rejects.toThrow();
  }, 4000);

  test("a refusal doesn't wait for a download whose cancel never finishes", async () => {
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) { controller.enqueue(new TextEncoder().encode("this is not gzip, whatever else it is") as Uint8Array<ArrayBuffer>); },
      cancel: () => new Promise(() => undefined),
    });
    await expect(read(stream)).rejects.toThrow("isn't gzip");
  }, 4000);
});
