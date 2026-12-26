import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { packTar } from "modern-tar";
import { siteFiles } from "../src/component/github/pages/archive";

/** The reader by itself, over streams that arrive as a network may split them. */

const files = { "index.html": "<h1>docs</h1>", ".nojekyll": "", "a/b.js": "x".repeat(5000) };

async function archive(): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new TextEncoder();
  return new Uint8Array(
    Bun.gzipSync(
      await packTar(Object.entries(files).map(([name, text]) => ({ header: { name, size: bytes.encode(text).byteLength }, body: bytes.encode(text) }))),
    ),
  );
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

  test("reads one of thousands of files, more than its decoder holds at once", async () => {
    const names = Array.from({ length: 3000 }, (_, index) => `page-${index}.html`);
    const bytes = new Uint8Array(Bun.gzipSync(await packTar(names.map((name) => ({ header: { name, size: 0 }, body: new Uint8Array(0) })))));
    expect(Object.keys(await read(inChunks(bytes, bytes.byteLength)))).toEqual(names);
  }, 10_000);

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
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("this is not gzip, whatever else it is"));
      },
      cancel: () => new Promise(() => {}),
    });
    await expect(read(stream)).rejects.toThrow("isn't gzip");
  }, 4000);

  test("reads a multi-megabyte archive with pauses between files when WritableStreamDefaultController.signal is unsupported (Convex)", async () => {
    const maybeDescriptor = Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(WritableStreamDefaultController.prototype, "signal"));
    Object.defineProperty(WritableStreamDefaultController.prototype, "signal", {
      configurable: true,
      get() {
        throw new TypeError("WritableStreamDefaultController.prototype.signal is not supported");
      },
    });
    try {
      const encoder = new TextEncoder();
      const entries: Record<string, string> = {
        "index.html": "<h1>docs</h1>",
        ".nojekyll": "",
        "first.bin": "a".repeat(2048),
        "big.txt": "e".repeat(2_200_000),
        "tail-1.txt": "b".repeat(800_000),
        "tail-2.txt": "c".repeat(800_000),
        "tail-3.txt": "d".repeat(800_000),
      };
      const tar = await packTar(
        Object.entries(entries).map(([name, text]) => ({
          header: { name, size: encoder.encode(text).byteLength },
          body: encoder.encode(text),
        })),
      );
      const bytes = new Uint8Array(Bun.gzipSync(tar));
      const found: Record<string, string> = {};
      for await (const file of siteFiles(inChunks(bytes, 16_384))) {
        found[file.path] = new TextDecoder().decode(file.bytes);
        if (file.path === "first.bin") await Bun.sleep(50);
      }
      expect(found).toEqual(entries);
    } finally {
      Reflect.deleteProperty(WritableStreamDefaultController.prototype, "signal");
      if (Option.isSome(maybeDescriptor)) Object.defineProperty(WritableStreamDefaultController.prototype, "signal", maybeDescriptor.value);
    }
  }, 10_000);
});
