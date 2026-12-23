import { getAuthUserId } from '@/lib/api-auth';
import { MediaError } from '@/lib/media/files';
import { receiveMediaUpload } from '@/lib/media/uploadRequest';

/**
 * POST /api/media/upload — stores one file in our media bucket for the signed-in
 * user (request format in src/lib/media/uploadRequest.ts).
 *
 * The middleware does not run for this path (see src/middleware.ts): Next.js
 * would otherwise buffer the body for it and cut it off at 10 MB. The route
 * authenticates the session itself.
 */
export async function POST(req: Request) {
  return receiveMediaUpload(req, async () => {
    const userId = await getAuthUserId();
    if (!userId) throw new MediaError('Unauthorized', 401);
    return Number(userId);
  });
}
