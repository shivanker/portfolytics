/**
 * The lexical scanner behind `write-sites.test.ts`. It is not a parser: it recognises the call
 * shapes this repository writes through, and reports every shape it cannot follow as a problem,
 * so a writer it cannot see fails the test instead of passing it.
 *
 * What it recognises:
 *
 * - A write call: `<anything>.<model delegate>.<write method>(` for a model of the schema.
 * - A raw query: `$queryRaw`, `$executeRaw`, and their `Unsafe` forms, whose argument is written
 *   at the call: a tagged template (`$queryRaw<T>\`...\``), `(Prisma.sql\`...\`)`, or for the
 *   `Unsafe` forms an inline string or template. The statement is that argument's text.
 *
 * What it reports (`Problem.shape`):
 *
 * - `computed-delegate`: a client indexed by a computed key (`db[model]`).
 * - `computed-method`: a delegate indexed by a computed key (`tx.account[method]`), or any
 *   computed access followed by a write call (`x[k].create(`).
 * - `extracted-delegate`: a client's delegate assigned to a name (or its type taken with
 *   `typeof`), destructured from a client, or named by its type (`Prisma.AccountDelegate`,
 *   `PrismaClient["account"]`), which is how TypeScript passes one to a function.
 * - `extracted-method`: a delegate's write method named without being called, or destructured.
 * - `transaction-argument`: `$transaction` given anything but an inline callback or an inline
 *   array.
 * - `raw-argument`: a raw query whose argument is not written at the call (built in a variable
 *   or a helper, or the method itself taken without a call).
 *
 * A client is `prisma`, a name the file declares with a client type (`PrismaClient`,
 * `Prisma.TransactionClient`, `Db`, `DbClient`), or the parameter of a callback given to
 * `$transaction`, `withUserWriteLock`, `withSerializableRetry`, or `readLedgerSnapshot`; only in
 * a file that refers to a client at all. A ledger row named `tx` is not a client unless the file
 * types it as one. A delegate passed straight into a function is seen only where that function
 * names the delegate's type (reported above); one that takes it as `any` or a generic is not.
 * Comments are blanked before anything is matched; strings and templates are not.
 *
 * Guarded: a site counts as taking the user's row lock when, inside its top-level declaration,
 * an awaited `lockUserForWrite(` comes before it in the text, or it lies inside the argument list
 * of a `withUserWriteLock(` call, or inside a function declared in that declaration and passed
 * by name as the last argument of `withUserWriteLock(`. A lock call that is not awaited, or that
 * comes after the write, does not count.
 */

export type Shape = "computed-delegate" | "computed-method" | "extracted-delegate" | "extracted-method" | "transaction-argument" | "raw-argument";

export type Site = {
  file: string;
  call: string;
  line: number;
  guarded: boolean;
  /** A write of a private model by its delegate, or raw SQL writing a private table. */
  privateWrite: boolean;
  /** Raw SQL that inserts, updates, deletes, or truncates: never read-only. */
  writesSql: boolean;
  /** The raw statement could not be read at the call (its argument is a `raw-argument` problem). */
  opaque: boolean;
};

export type Problem = { file: string; line: number; shape: Shape; text: string };

export type ScanOptions = { models: readonly string[]; privateModels: readonly string[] };

export const WRITE_METHODS = ["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"];
const CLIENT_TYPES = /\b([A-Za-z_$][\w$]*)\??\s*:\s*(?:Prisma\.TransactionClient|PrismaClient|DbClient|Db)\b(?!\.)/g;
const CLIENT_FILE = /PrismaClient|TransactionClient|\$transaction|from\s+["']@\/lib\/prisma["']/;
const DEFAULT_CLIENTS = ["prisma"];
/** The parameter of a callback handed to something that runs it with a transaction client. */
const CLIENT_CALLBACKS = /(?:\$transaction|\b(?:withUserWriteLock|withSerializableRetry|readLedgerSnapshot))\s*\([^()]*?(?:async\s*)?\(\s*([A-Za-z_$][\w$]*)/g;
/** A delegate's own type, the way a delegate is passed to a function that takes one. */
const DELEGATE_TYPE = /\bPrisma\s*\.\s*\w+Delegate\b|\b(?:PrismaClient|TransactionClient|DbClient|Db)\s*\[\s*["'`]/g;
const LOCK_AWAITED = /\bawait\s+lockUserForWrite\s*\(/g;
const WRAPPER = /\bwithUserWriteLock\s*\(/g;
const DECLARATION = /^(export\s+)?(default\s+)?(async\s+)?function\b|^(export\s+)?(const|let)\s+[\w$]+|^(export\s+)?(abstract\s+)?class\b/gm;
const SQL_WRITE = /\bINSERT\s+INTO\b|\bUPDATE\s+(?:ONLY\s+)?"?[\w.]+"?(?:\s+(?:AS\s+)?\w+)?\s+SET\b|\bDELETE\s+FROM\b|\bTRUNCATE\b|\bMERGE\s+INTO\b/i;

const escape = (text: string) => text.replace(/[$]/g, "\\$");
const lowerFirst = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
const upperFirst = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Where a quoted string that opens at `at` closes (the index after its closing quote). */
function stringEnd(text: string, at: number): number {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === quote) return i + 1;
    else if (text[i] === "\n") return i;
  }
  return text.length;
}

/** Where a template that opens at `at` closes (the index after its closing backtick). */
export function templateEnd(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "`") return i + 1;
    else if (text[i] === "$" && text[i + 1] === "{") i = codeEnd(text, i + 2, "}") - 1;
  }
  return text.length;
}

/**
 * Scans code from `at` to the bracket `close` that balances it (the index after it), skipping
 * strings and templates. Used for `${...}` and argument lists.
 */
function codeEnd(text: string, at: number, close: string): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack = [close];
  for (let i = at; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'") i = stringEnd(text, i) - 1;
    else if (c === "`") i = templateEnd(text, i) - 1;
    else if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return text.length;
}

/** A `/` at `at` starts a regular expression literal when what precedes it cannot end a value. */
function startsRegex(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  if (i < 0) return true;
  if (/[(,=:[!&|?{};+\-*%<>~^]/.test(text[i])) return true;
  const word = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, i - 10), i + 1));
  return word !== null && ["return", "typeof", "case", "in", "of", "void", "yield", "await"].includes(word[1]);
}

/** The text with every comment's characters replaced by spaces (newlines kept, so lines match). */
export function blankComments(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) if (out[i] !== "\n") out[i] = " ";
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'") i = stringEnd(text, i) - 1;
    else if (c === "`") i = templateEnd(text, i) - 1;
    else if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end - 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      blank(i, end < 0 ? text.length : end + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === "/" && startsRegex(text, i)) {
      let inClass = false;
      let j = i + 1;
      for (; j < text.length && text[j] !== "\n"; j += 1) {
        if (text[j] === "\\") j += 1;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
      }
      i = j;
    }
  }
  return out.join("");
}

/** The raw query's argument at `at` (just after the method name): its statement, or null when it is not written at the call. */
function rawStatement(text: string, at: number, unsafe: boolean): string | null {
  let i = at;
  const skip = () => {
    while (i < text.length && /\s/.test(text[i])) i += 1;
  };
  skip();
  if (text[i] === "<") {
    // Type arguments: balance angle brackets (an arrow `=>` inside does not close one).
    let depth = 0;
    for (; i < text.length; i += 1) {
      if (text[i] === "<") depth += 1;
      else if (text[i] === ">" && text[i - 1] !== "=") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    skip();
  }
  const template = (from: number) => text.slice(from + 1, templateEnd(text, from) - 1);
  if (!unsafe && text[i] === "`") return template(i);
  if (text[i] !== "(") return null;
  i += 1;
  skip();
  if (unsafe && (text[i] === '"' || text[i] === "'")) return text.slice(i + 1, stringEnd(text, i) - 1);
  if (unsafe && text[i] === "`") return template(i);
  const sql = /^Prisma\s*\.\s*sql\s*`/.exec(text.slice(i));
  if (!unsafe && sql) return template(i + sql[0].length - 1);
  return null;
}

/** Spans of `[start, end)` that a lock wrapper's callback covers, inside one declaration. */
function wrapperSpans(unit: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const match of unit.matchAll(WRAPPER)) {
    const open = match.index! + match[0].length;
    const end = codeEnd(unit, open, ")");
    spans.push([open, end]);
    // A function passed by name as the wrapper's last argument: its declaration in this unit.
    const named = /,\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(unit.slice(open, end));
    if (!named) continue;
    const declared = new RegExp(`\\b(?:const|let)\\s+${escape(named[1])}\\s*=|\\bfunction\\s+${escape(named[1])}\\s*\\(`).exec(unit);
    if (!declared) continue;
    const body = unit.indexOf("{", declared.index);
    if (body < 0 || body > match.index!) continue;
    spans.push([declared.index, codeEnd(unit, body + 1, "}")]);
  }
  return spans;
}

/** Whether the site at `position` (relative to its declaration's text) takes the user's row lock. */
export function isGuarded(unit: string, position: number): boolean {
  for (const match of unit.matchAll(LOCK_AWAITED)) if (match.index! < position) return true;
  return wrapperSpans(unit).some(([start, end]) => start <= position && position < end);
}

export function scanSource(file: string, source: string, options: ScanOptions): { sites: Site[]; problems: Problem[] } {
  const text = blankComments(source);
  const delegates = options.models.map(lowerFirst);
  const D = delegates.join("|");
  const W = WRITE_METHODS.join("|");
  const starts = [...text.matchAll(DECLARATION)].map((match) => match.index!);
  const unitOf = (position: number) => {
    const start = Math.max(0, ...starts.filter((at) => at <= position));
    const end = Math.min(text.length, ...starts.filter((at) => at > position));
    // The declaration's own line names it (which may be the lock itself): the body starts after.
    const bodyAt = text.indexOf("\n", start) + 1 || end;
    return { unit: text.slice(bodyAt, end), offset: bodyAt };
  };
  const guarded = (position: number) => {
    const { unit, offset } = unitOf(position);
    return position >= offset && isGuarded(unit, position - offset);
  };
  const lineOf = (position: number) => text.slice(0, position).split("\n").length;
  const sourceLine = (position: number) => source.split("\n")[lineOf(position) - 1].trim().slice(0, 120);

  const sites: Site[] = [];
  const problems: Problem[] = [];
  const problem = (position: number, shape: Shape) => problems.push({ file, line: lineOf(position), shape, text: sourceLine(position) });

  for (const match of text.matchAll(new RegExp(`\\.\\s*(${D})\\s*\\.\\s*(${W})\\s*\\(`, "g"))) {
    const model = upperFirst(match[1]);
    sites.push({ file, call: `${match[1]}.${match[2]}`, line: lineOf(match.index!), guarded: guarded(match.index!), privateWrite: options.privateModels.includes(model), writesSql: false, opaque: false });
  }
  const privateSql = new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE(?:\\s+TABLE)?)\\s+(?:ONLY\\s+)?"(${options.privateModels.join("|")})"`, "i");
  for (const match of text.matchAll(/\$(queryRaw|executeRaw)(Unsafe)?\b/g)) {
    const statement = rawStatement(text, match.index! + match[0].length, Boolean(match[2]));
    if (statement === null) problem(match.index!, "raw-argument");
    sites.push({
      file,
      call: `$${match[1]}${match[2] ?? ""}`,
      line: lineOf(match.index!),
      guarded: guarded(match.index!),
      privateWrite: statement !== null && privateSql.test(statement),
      writesSql: statement !== null && SQL_WRITE.test(statement),
      opaque: statement === null
    });
  }

  for (const match of text.matchAll(/\$transaction\s*\(\s*/g)) {
    const rest = text.slice(match.index! + match[0].length);
    if (!/^(async\b|\(|function\b|\[|[A-Za-z_$][\w$]*\s*=>)/.test(rest)) problem(match.index!, "transaction-argument");
  }

  // A delegate's write method named without a call, by any receiver, or destructured.
  for (const match of text.matchAll(new RegExp(`\\.\\s*(${D})\\s*(?:\\?\\.|\\.)\\s*(${W})\\b(?!\\s*\\()`, "g"))) problem(match.index!, "extracted-method");
  for (const match of text.matchAll(new RegExp(`\\{[^{}]*\\b(${W})\\b[^{}]*\\}\\s*=(?![=>])\\s*(?:await\\s+)?[\\w$.?]*\\.\\s*(${D})\\b`, "g"))) problem(match.index!, "extracted-method");
  // Computed access followed by a write call, and a delegate indexed by a computed key.
  for (const match of text.matchAll(new RegExp(`\\]\\s*(?:\\?\\.|\\.)\\s*(${W})\\s*\\(`, "g"))) problem(match.index!, "computed-method");
  for (const match of text.matchAll(new RegExp(`\\.\\s*(${D})\\s*(?:\\?\\.)?\\s*\\[`, "g"))) problem(match.index!, "computed-method");

  for (const match of text.matchAll(DELEGATE_TYPE)) problem(match.index!, "extracted-delegate");
  if (CLIENT_FILE.test(text)) {
    const clients = new Set(DEFAULT_CLIENTS);
    for (const match of text.matchAll(CLIENT_TYPES)) clients.add(match[1]);
    for (const match of text.matchAll(CLIENT_CALLBACKS)) clients.add(match[1]);
    const C = [...clients].map(escape).join("|");
    const client = `(?<![\\w$.])(?:${C})`;
    for (const match of text.matchAll(new RegExp(`${client}\\s*(?:\\?\\.)?\\s*\\[`, "g"))) problem(match.index!, "computed-delegate");
    // A delegate assigned to a name (or its type taken), or destructured from a client.
    const reference = `${client}\\s*(?:\\?\\.|\\.)\\s*(?:${D})\\b`;
    for (const match of text.matchAll(new RegExp(`(?:(?<![=!<>])=(?![=>])|\\btypeof)\\s*(?:await\\s+)?${reference}(?!\\s*(?:\\?\\.|\\.|\\[|\\())`, "g"))) problem(match.index!, "extracted-delegate");
    for (const match of text.matchAll(new RegExp(`\\{[^{}]*\\b(?:${D})\\b[^{}]*\\}\\s*=(?![=>])\\s*(?:await\\s+)?${client}\\s*[;\\n)]`, "g"))) problem(match.index!, "extracted-delegate");
  }
  return { sites, problems };
}
