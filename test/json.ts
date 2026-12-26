import { Array as Arr, Option, Predicate, Record, Schema } from "effect";

/** What the fakes send and read. An API sends null for what isn't there, which these write from an Option. */

const encodeNullable = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));

/** The change of a site that ends its domain, as a caller sends it: null. */
export const withoutDomain = Schema.encodeSync(Schema.Struct({ domain: Schema.OptionFromNullOr(Schema.String) }))({ domain: Option.none() });

/** `value` as an API sends it: each Option in it as its value, or null for none. */
export const asSent = (value: unknown): unknown => {
  if (Option.isOption(value)) return encodeNullable(Option.map(value, asSent));
  if (Array.isArray(value)) return value.map(asSent);
  return Predicate.isObject(value) ? Record.map(value, asSent) : value;
};

export const json = (value: unknown, status = 200): Response => Response.json(asSent(value), { status });

/** An answer without a body. */
export const empty = (status: number, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(new ReadableStream({ start: (stream) => stream.close() }), { status, headers });

/** A request's JSON body in the shape its endpoint takes, or a failure that names what is wrong with it. */
export const bodyOf = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string): S["Type"] =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text);

/** The segments of a path, each unescaped, to route a request by. */
export interface Segments {
  readonly count: number;
  readonly text: string;
  is(index: number, text: string): boolean;
  /** The segment, of a path already known to be that long. */
  at(index: number): string;
  after(count: number): Segments;
}
const segments = (all: ReadonlyArray<string>): Segments => ({
  count: all.length,
  text: all.join("/"),
  is: (index, text) => Option.contains(Arr.get(all, index), text),
  at: (index) => Option.getOrThrow(Arr.get(all, index)),
  after: (count) => segments(all.slice(count)),
});
export const segmentsOf = (path: string): Segments => segments(path.split("/").map(decodeURIComponent));
