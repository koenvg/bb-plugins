export class AttachmentRequestError extends Error {
  override name = "AttachmentRequestError";
  readonly status: 400 | 413;
  constructor(status: 400 | 413, message: string) {
    super(message);
    this.status = status;
  }
}
