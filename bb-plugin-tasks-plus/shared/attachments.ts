export const TASKS_PLUS_API_BASE = "/api/v1/plugins/tasks-plus";
export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENT_PREVIEW_BYTES = 1024 * 1024;

export const isMarkdownPreviewEligible = function isMarkdownPreviewEligible(attachment: {
  fileName: string;
  isImage: boolean;
}): boolean {
  if (attachment.isImage) {
    return false;
  }
  const extension = /\.[A-Za-z]+$/u.exec(attachment.fileName)?.[0].toLowerCase();
  return extension === ".md" || extension === ".markdown";
};

export const attachmentPreviewUrl = function attachmentPreviewUrl(attachmentId: string): string {
  return `${TASKS_PLUS_API_BASE}/http/attachments/preview?attachmentId=${encodeURIComponent(attachmentId)}`;
};

export const hasBinaryTextControls = function hasBinaryTextControls(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0);
    if (code === undefined) {
      continue;
    }
    if (
      code <= 8 ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      (code >= 127 && code <= 159)
    ) {
      return true;
    }
  }
  return false;
};

export const attachmentDownloadUrl = function attachmentDownloadUrl(attachmentId: string): string {
  return `${TASKS_PLUS_API_BASE}/http/attachments/download?attachmentId=${encodeURIComponent(attachmentId)}`;
};
export const formatFileSize = function formatFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  const kb = sizeBytes / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)} KB`;
  }
  return `${(kb / 1024).toFixed(1)} MB`;
};
