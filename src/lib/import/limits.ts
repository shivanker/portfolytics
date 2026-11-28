/**
 * Upload size limits, shared by the browser form and the server (no Node imports, so the client
 * bundle can use them). The server enforces them in `src/lib/import/upload.ts`.
 */

/** The largest compressed file accepted (4 MiB, under the hosting platform's 4.5 MB request limit). */
export const MAX_COMPRESSED_BYTES = 4 * 1024 * 1024;
/** Room for the multipart envelope and the form's other fields. */
export const MAX_FORM_OVERHEAD_BYTES = 64 * 1024;
export const MAX_UPLOAD_BODY_BYTES = MAX_COMPRESSED_BYTES + MAX_FORM_OVERHEAD_BYTES;
/** The largest file accepted once inflated (16 MiB of text). */
export const MAX_INFLATED_BYTES = 16 * 1024 * 1024;
/** The most rows (ledger rows plus held-out rows) one file may stage, so a commit stays bounded. */
export const MAX_STATEMENT_ROWS = 20_000;
/**
 * The most lines a file may have (ten times the row limit, which no real statement reaches: an
 * Interactive Brokers trade takes up to three or four lines). Counted on the inflated text before
 * the file is stored or parsed, because sixteen mebibytes of two-byte lines is 8.4 million records
 * that gzip to 16 KiB and exhaust memory in the parser (review 2, finding 1).
 */
export const MAX_FILE_LINES = 10 * MAX_STATEMENT_ROWS;
/**
 * The most upload text one user may keep stored, summed over every upload (inflated sizes; the
 * files are stored compressed). Years of statements from several brokers come to a few tens of
 * MiB, so a real user never meets it; it bounds what one account can make the database hold
 * (review 2, finding 8).
 */
export const MAX_STORED_UPLOAD_BYTES = 512 * 1024 * 1024;
/** The most previews one user may leave staged (not committed or discarded) at once. */
export const MAX_STAGED_IMPORTS = 25;
/** An upload left PENDING without a batch for this long did not finish staging and is listed for deletion. */
export const UNFINISHED_UPLOAD_MINUTES = 15;
