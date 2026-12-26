import { Array as Arr, Option } from "effect";
import { Gunzip } from "fflate";
import { createTarDecoder, type ParsedTarEntry } from "modern-tar";
import { hasControlCharacter } from "../names";

/**
 * A site's archive, a gzipped tar whose root is the site's root, read one file at a time: what is in memory is one
 * file and what inflating the next 16 KiB of the archive gives, so a large site fits the 64 MiB a Convex action has.
 */

/** The most an uploaded archive may be, as the server stores it. */
export const LARGEST_ARCHIVE_BYTES = 20 * 1024 * 1024;
/** The most one file may be: it is held whole, as text or base64, while GitHub is given it. */
export const LARGEST_FILE_BYTES = 8 * 1024 * 1024;
/** The most every file together may be, and how many there may be, which a small archive could otherwise inflate past. */
export const LARGEST_SITE_BYTES = 100 * 1024 * 1024;
export const MOST_FILES = 5000;

/** The archive isn't a site this connector publishes; the reason is what the job's log shows. */
export class ArchiveRefused extends Error {
  readonly _tag = "ArchiveRefused";
}

export interface SiteFile {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/** How much compressed data is inflated at once: gzip expands at most about 1,030 times, so this is at most 16 MiB. */
const INFLATE_AT_ONCE_BYTES = 16 * 1024;
/**
 * How much unpacked tar is fed to the decoder at once, only while a read waits for it: stays far under modern-tar's
 * 1 MiB backpressure limit, where it reads `WritableStreamDefaultController.prototype.signal` (unsupported in Convex).
 */
const DECODER_SLICE_BYTES = 64 * 1024;

/**
 * Ends a download nobody reads on, without waiting for it: cancelling a fetch's body whose data is still arriving may
 * never finish, and the refusal must not wait on it.
 */
const abandon = (reader: { cancel(): Promise<void> }): void => {
  reader.cancel().catch(() => {});
};

type Chunk = Uint8Array<ArrayBuffer>;

interface Inflater {
  /** The next slice, or none once the archive is all inflated. */
  next(): Promise<Option.Option<Chunk>>;
  close(): void;
}

/**
 * Inflates `compressed` on demand and yields slices of at most `DECODER_SLICE_BYTES`. fflate, because Convex's runtime
 * has no `DecompressionStream`.
 */
function createInflater(compressed: ReadableStream<Uint8Array>): Inflater {
  const reader = compressed.getReader();
  let pending: Uint8Array = new Uint8Array(0);
  let read = 0;
  let produced = 0;
  let ended = false;
  let out: Array<Chunk> = [];
  let outHead = 0;
  let outOffset = 0;
  const gunzip = new Gunzip((chunk) => {
    produced += chunk.byteLength;
    if (chunk.byteLength > 0) out.push(new Uint8Array(chunk));
  });
  // A second gzip member would be read as a second archive, so it isn't one this job packed.
  gunzip.onmember = (offset) => {
    if (offset > 0) throw new ArchiveRefused("the archive holds more than one gzip stream");
  };

  function sliceOf(head: Chunk): Chunk {
    const end = Math.min(outOffset + DECODER_SLICE_BYTES, head.byteLength);
    const slice = outOffset === 0 && end === head.byteLength ? head : head.subarray(outOffset, end);
    if (end === head.byteLength) {
      outHead += 1;
      outOffset = 0;
      if (outHead === out.length) {
        out = [];
        outHead = 0;
      }
    } else {
      outOffset = end;
    }
    return slice;
  }
  const takeSlice = (): Option.Option<Chunk> => Option.map(Arr.get(out, outHead), sliceOf);

  return {
    async next() {
      const maybeSlice = takeSlice();
      if (Option.isSome(maybeSlice)) return maybeSlice;
      try {
        while (out.length === 0 && !ended) {
          if (pending.byteLength === 0) {
            const next = await reader.read();
            if (next.done) {
              ended = true;
              gunzip.push(new Uint8Array(0), true);
              if (produced > LARGEST_SITE_BYTES) throw new ArchiveRefused(`the site is larger than ${LARGEST_SITE_BYTES} bytes unpacked`);
              break;
            }
            pending = next.value;
            read += next.value.byteLength;
            if (read > LARGEST_ARCHIVE_BYTES) throw new ArchiveRefused(`the archive is larger than ${LARGEST_ARCHIVE_BYTES} bytes`);
            continue;
          }
          const slice = pending.subarray(0, INFLATE_AT_ONCE_BYTES);
          pending = pending.subarray(slice.byteLength);
          gunzip.push(slice);
          if (produced > LARGEST_SITE_BYTES) throw new ArchiveRefused(`the site is larger than ${LARGEST_SITE_BYTES} bytes unpacked`);
        }
      } catch (error) {
        abandon(reader);
        throw error instanceof ArchiveRefused ? error : new ArchiveRefused("the archive isn't gzip");
      }
      return takeSlice();
    },
    close(): void {
      abandon(reader);
    },
  };
}

/**
 * The path a file has in the site, or why it can't have one. Nothing here writes to a disk, but GitHub's tree must not
 * get a path git reads specially, nor one whose place in the branch would run something (`.github/workflows`).
 */
export function sitePath(name: string): { readonly path: string } | { readonly reason: string } {
  const path = name.replace(/^(?:\.\/)+/, "");
  if (path === "" || path.length > 1024) return { reason: `"${name.slice(0, 100)}" isn't a file's path` };
  if (path.startsWith("/") || path.includes("\\") || hasControlCharacter(path)) return { reason: `"${path}" isn't a relative path` };
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return { reason: `"${path}" doesn't stay inside the site` };
  if (segments.some((segment) => segment.toLowerCase() === ".git" || /^git~\d+$/i.test(segment))) return { reason: `"${path}" is git's own` };
  if (Option.exists(Arr.head(segments), (first) => first.toLowerCase() === ".github"))
    return { reason: `"${path}" is under .github, which GitHub reads as the repository's own settings and workflows` };
  return { path };
}

/**
 * Waits for a read, inflating more of the archive only while it isn't done. `read` must be the stream's own: one wrapped in
 * another promise settles later than its data arrives, and the decoder is then fed until it is full and waits forever.
 */
type Pull = <T>(read: () => Promise<T>) => Promise<T>;

async function bytesOf(body: ReadableStream<Uint8Array>, size: number, pull: Pull): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(size);
  let offset = 0;
  const reader = body.getReader();
  for (;;) {
    const next = await pull(() => reader.read());
    if (next.done) break;
    if (offset + next.value.byteLength > size) throw new ArchiveRefused("a file in the archive is longer than its header says");
    bytes.set(next.value, offset);
    offset += next.value.byteLength;
  }
  if (offset !== size) throw new ArchiveRefused("a file in the archive is cut short");
  return bytes;
}

/** Each file of the archive, in its order. Fails with `ArchiveRefused`. */
export async function* siteFiles(compressed: ReadableStream<Uint8Array>): AsyncGenerator<SiteFile, void, void> {
  const inflater = createInflater(compressed);
  const decoder = createTarDecoder({ strict: true });
  const reader = decoder.readable.getReader();
  const writer = decoder.writable.getWriter();
  let writerClosed = false;

  const pull: Pull = async <T>(read: () => Promise<T>): Promise<T> => {
    let settled = false;
    const pending = read();
    const markSettled = (): void => {
      settled = true;
    };
    pending.then(markSettled, markSettled);
    await Promise.resolve();
    while (!settled && !writerClosed) {
      let maybeInflated: Option.Option<Chunk>;
      try {
        maybeInflated = await inflater.next();
      } catch (error) {
        writer.abort(error).catch(() => {});
        throw error;
      }
      try {
        if (Option.isNone(maybeInflated)) {
          writerClosed = true;
          await writer.close();
        } else {
          await writer.write(maybeInflated.value);
        }
      } catch (error) {
        await Promise.resolve();
        if (settled) return await pending;
        throw error;
      }
      await Promise.resolve();
    }
    return await pending;
  };

  try {
    yield* filesOf(reader, pull);
  } finally {
    inflater.close();
    abandon(reader);
    if (!writerClosed) writer.abort().catch(() => {});
  }
}

async function* filesOf(reader: ReadableStreamDefaultReader<ParsedTarEntry>, pull: Pull): AsyncGenerator<SiteFile, void, void> {
  const seen = new Set<string>();
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await pull(() => reader.read());
    } catch (error) {
      throw error instanceof ArchiveRefused ? error : new ArchiveRefused("the archive isn't a tar archive");
    }
    if (next.done) return;
    const { header, body } = next.value;
    const type = Option.getOrElse(Option.fromUndefinedOr(header.type), () => "file");
    if (type === "directory") {
      await body.cancel();
      continue;
    }
    // A link, a device or an unknown kind: a site is files, and a link could name one outside it.
    if (type !== "file") throw new ArchiveRefused(`"${header.name}" is a ${type}, not a file`);
    const named = sitePath(header.name);
    if ("reason" in named) throw new ArchiveRefused(named.reason);
    if (seen.has(named.path)) throw new ArchiveRefused(`"${named.path}" is in the archive twice`);
    if (seen.size >= MOST_FILES) throw new ArchiveRefused(`the site has more than ${MOST_FILES} files`);
    if (header.size > LARGEST_FILE_BYTES) throw new ArchiveRefused(`"${named.path}" is ${header.size} bytes, larger than ${LARGEST_FILE_BYTES}`);
    seen.add(named.path);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await bytesOf(body, header.size, pull);
    } catch (error) {
      throw error instanceof ArchiveRefused ? error : new ArchiveRefused("the archive isn't a tar archive");
    }
    yield { path: named.path, bytes };
  }
}
