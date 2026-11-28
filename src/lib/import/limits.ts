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
