/**
 * Writes a large JSON document piece by piece, byte for byte as `JSON.stringify(value, null, 2)`
 * would write it whole, so a response can stream a document no process ever holds at once (the
 * user's export, `src/lib/export/user-export.ts`).
 *
 * A document is an object whose members are produced lazily, in order: a member's value is
 * computed only when the writer reaches it, after every earlier member has been written. A value
 * is either a plain JSON value (written with `JSON.stringify`, re-indented to its depth) or a
 * `streamed` one, which writes itself: typically `arrayText` over an async iterable of elements
 * read a page at a time. `JSON.stringify` never puts a raw line break inside a string, so
 * re-indenting is a plain replacement of line breaks.
 *
 * Pure: no database, no logging. Members whose plain value is `undefined` are left out, as
 * `JSON.stringify` leaves them out of an object.
 */

const INDENT = "  ";

/** A value that writes its own JSON text at a given depth. */
export class Streamed {
  constructor(readonly write: (depth: number) => AsyncIterable<string>) {}
}

export function streamed(write: (depth: number) => AsyncIterable<string>): Streamed {
  return new Streamed(write);
}

export type Member = readonly [key: string, value: unknown];

/** `JSON.stringify(value, null, 2)` as it appears nested `depth` levels deep. */
export function fragment(value: unknown, depth: number): string {
  const text = JSON.stringify(value, null, 2) as string | undefined;
  if (text === undefined) throw new TypeError("The value has no JSON form");
  return depth === 0 ? text : text.replace(/\n/g, `\n${INDENT.repeat(depth)}`);
}

/** An array whose elements arrive one at a time (an element may be `streamed`), written at `depth`. */
export async function* arrayText(items: AsyncIterable<unknown> | Iterable<unknown>, depth: number): AsyncGenerator<string> {
  const inner = INDENT.repeat(depth + 1);
  let first = true;
  for await (const item of items) {
    const prefix = `${first ? "[\n" : ",\n"}${inner}`;
    first = false;
    if (item instanceof Streamed) {
      yield prefix;
      yield* item.write(depth + 1);
    } else {
      yield prefix + fragment(item, depth + 1);
    }
  }
  yield first ? "[]" : `\n${INDENT.repeat(depth)}]`;
}

/** An object whose members arrive one at a time (each value computed when it is reached), written at `depth`. */
export async function* objectText(members: AsyncIterable<Member> | Iterable<Member>, depth: number): AsyncGenerator<string> {
  const inner = INDENT.repeat(depth + 1);
  let first = true;
  for await (const [key, value] of members) {
    if (value === undefined) continue;
    yield `${first ? "{\n" : ",\n"}${inner}${JSON.stringify(key)}: `;
    first = false;
    if (value instanceof Streamed) yield* value.write(depth + 1);
    else yield fragment(value, depth + 1);
  }
  yield first ? "{}" : `\n${INDENT.repeat(depth)}}`;
}

/** Joins small pieces into chunks of at least `minChars` characters (a piece larger than that passes through whole). */
export async function* coalesce(pieces: AsyncIterable<string>, minChars: number): AsyncGenerator<string> {
  let buffer: string[] = [];
  let size = 0;
  for await (const piece of pieces) {
    buffer.push(piece);
    size += piece.length;
    if (size >= minChars) {
      yield buffer.join("");
      buffer = [];
      size = 0;
    }
  }
  if (size > 0) yield buffer.join("");
}

/**
 * A byte stream over text pieces, pulled only as fast as the reader reads (nothing is produced
 * ahead of demand). When producing fails, `onError` is told and the stream errors with a fixed
 * message, so nothing from the failure reaches whatever reports the broken stream; cancelling
 * the stream (the client went away) stops the producer.
 */
export function textByteStream(pieces: AsyncIterable<string>, onError: (error: unknown) => void): ReadableStream<Uint8Array> {
  const iterator = pieces[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        onError(error);
        controller.error(new Error("The export stopped before it was complete"));
      }
    },
    async cancel() {
      try {
        await iterator.return?.(undefined);
      } catch (error) {
        onError(error);
      }
    }
  });
}
