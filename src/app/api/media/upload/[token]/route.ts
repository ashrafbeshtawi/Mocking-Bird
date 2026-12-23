import { receiveMediaUpload } from '@/lib/media/uploadRequest';
import { claimMediaUploadLink } from '@/lib/media/uploadLinks';

/**
 * POST /api/media/upload/<token> — the same upload as POST /api/media/upload, for
 * MCP clients: a one-time link from the MCP tool create_media_upload takes the
 * place of the session. Like that route, it runs without the middleware.
 */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return receiveMediaUpload(req, () => claimMediaUploadLink(token));
}
