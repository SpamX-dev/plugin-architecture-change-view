/** Failures that must stop a relation build before a partial Java graph is saved. */
export type JavaIndexErrorCode = "INCOMPLETE_VIEW" | "STALE_VIEW";

export class JavaIndexError extends Error {
  constructor(readonly code: JavaIndexErrorCode, message: string) {
    super(message);
    this.name = "JavaIndexError";
  }
}
