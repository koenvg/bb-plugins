export type PreviewErrorCode =
  | "invalid-request"
  | "missing"
  | "unsupported"
  | "too-large"
  | "failed";

export class PreviewReadError extends Error {
  override name = "PreviewReadError";
  readonly code: PreviewErrorCode;
  constructor(code: PreviewErrorCode) {
    super(code);
    this.code = code;
  }
}
