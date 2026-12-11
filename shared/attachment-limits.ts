/**
 * Non-image attachment limits shared by the upload endpoint
 * (POST /api/projects/:projectId/upload-attachments) and the steer contract.
 */

/** Files one attachment upload accepts, and so files one steer may carry (B-1933). */
export const ATTACHMENT_MAX_FILES = 20;
