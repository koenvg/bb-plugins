import type { Attachment } from "../db";

export class AttachmentCleanupError extends Error {
  readonly attachment: Attachment;
  readonly cleanupCause: unknown;
  constructor(attachment: Attachment, cleanupCause: unknown) {
    super(`Failed to remove attachment blob: ${attachment.fileName}`);
    this.attachment = attachment;
    this.cleanupCause = cleanupCause;
    this.name = "AttachmentCleanupError";
  }
}
