'use client';

/** An uploaded file as /api/media/upload returns it. */
export interface MediaUploadResult {
  /** The file's random id. */
  publicId: string;
  /** Public URL the platforms fetch the file from. */
  publicUrl: string;
  resourceType: 'image' | 'video';
  /** File extension, e.g. jpg or mp4. */
  format: string;
  bytes: number;
  originalFilename: string;
}

/**
 * Uploads one file to our server (/api/media/upload), streaming the raw file as
 * the request body. XHR rather than fetch, for upload progress.
 */
export function uploadMedia(
  file: File,
  onProgress?: (progress: number) => void,
  options: { kind?: 'thumbnail' } = {}
): Promise<MediaUploadResult> {
  const url = options.kind ? `/api/media/upload?kind=${options.kind}` : '/api/media/upload';

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });

    xhr.addEventListener('load', () => {
      let body: (Partial<MediaUploadResult> & { error?: string }) | null = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // handled below
      }
      if (xhr.status >= 200 && xhr.status < 300 && body?.publicUrl) {
        resolve({ ...(body as MediaUploadResult), originalFilename: file.name });
      } else {
        reject(new Error(body?.error || `Upload failed for ${file.name} (HTTP ${xhr.status})`));
      }
    });
    xhr.addEventListener('error', () => reject(new Error(`Network error while uploading ${file.name}`)));
    xhr.addEventListener('abort', () => reject(new Error(`Upload aborted for ${file.name}`)));

    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.send(file);
  });
}
