import { uploadAndWaitActive, type FilesContext } from '../llm/files.js';
import type { RemoteFile } from '../schemas/video.js';

export interface UploadRequest {
  path: string;
  mimeType: string;
  /** The video key; shown in the Files API console, never a path. */
  displayName: string;
}

export interface Uploader {
  /** Resolves to a `gemini_files` RemoteFile once the file is ACTIVE; rejects on failure. */
  upload(req: UploadRequest, signal?: AbortSignal): Promise<RemoteFile>;
}

/** The real uploader: the Files API through src/llm (rule 3). */
export class GeminiFilesUploader implements Uploader {
  constructor(private readonly ctx: FilesContext) {}

  async upload(req: UploadRequest, signal?: AbortSignal): Promise<RemoteFile> {
    const file = await uploadAndWaitActive(
      this.ctx,
      { path: req.path, mimeType: req.mimeType, displayName: req.displayName },
      { ...(signal ? { signal } : {}), subjectRef: req.displayName },
    );
    return { backend: 'gemini_files', name: file.name, uri: file.uri, expiresAt: file.expiresAt };
  }
}
