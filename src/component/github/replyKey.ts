import { Array as Arr, Option, pipe } from "effect";

/**
 * The key `replyToPullRequest` posts a comment under, kept in the comment itself, since a connector keeps nothing. GitHub's
 * comment has no field for an app's own data, and its body is Markdown, which shows an HTML comment to nobody
 * (https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#hiding-content-with-comments).
 * So the key is the body's first line, `<!-- jive-key: <hex> -->`, and the caller's text follows it.
 *
 * Nothing a caller passes can change what the marker says. The key is written as the hex of its UTF-8 bytes, so it holds no
 * `-->` that could end the marker early. The marker is read only at the very start of a body, where the connector wrote it,
 * so a marker inside the caller's text, or in anyone's comment below the first line, is never read as one. At the start, the
 * marker is a Markdown block of its own, so no unclosed code fence or tag in the caller's text can make it shown. The connector
 * reads the key only from comments the connected account wrote; in anyone else's, the marker is text.
 */

/** The longest key a comment carries: a key names a comment and a purpose. */
export const MAX_KEY_LENGTH = 200;

const MARKED = /^<!-- jive-key: ((?:[0-9a-f]{2})+) -->\r?\n/;

const hexOf = (key: string): string => Array.from(new TextEncoder().encode(key), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Whether a caller's key can be written: at least a character, at most {@link MAX_KEY_LENGTH}. */
export const isKey = (key: string): boolean => key !== "" && key.length <= MAX_KEY_LENGTH;

/** The body a comment is posted or edited with: the marker of `key`, then `body`. */
export const withKey = ({ body, key }: { readonly body: string; readonly key: string }): string => `<!-- jive-key: ${hexOf(key)} -->\n${body}`;

/** What a body holds: the key its first line marks, if any, and the text after it (the whole body where there is none). */
export interface Marked {
  readonly maybeKey: Option.Option<string>;
  readonly text: string;
}

/** The key a body's first line marks, and its text without that line. Hex that isn't a key's UTF-8 bytes marks none. */
export const markedIn = (body: string): Marked => {
  const maybeMatch = Option.fromNullOr(MARKED.exec(body));
  const maybeKey = pipe(
    maybeMatch,
    Option.flatMap((match) => Arr.get(match, 1)),
    Option.flatMap((hex) => {
      const bytes = new Uint8Array(hex.length / 2);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
      const key = new TextDecoder().decode(bytes);
      // Bytes that aren't UTF-8 decode to replacement characters, which encode back to other bytes.
      return hexOf(key) === hex && isKey(key) ? Option.some(key) : Option.none();
    }),
  );
  return Option.match(Option.all({ match: maybeMatch, key: maybeKey }), {
    onNone: () => ({ maybeKey: Option.none(), text: body }),
    onSome: ({ match, key }) => ({ maybeKey: Option.some(key), text: body.slice(match[0].length) }),
  });
};
