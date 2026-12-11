import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { LINK_ERROR_CODES } from "@/utils/constants/publicLinkConstants";
import {
  LinkAccessError,
  buildContentDisposition,
  fetchStoredFile,
  findFileInLink,
  hasStoredFile,
  resolveLink,
  respondWithLinkError,
} from "@/utils/sharing/publicLinks";

const jsonError = (message, status) => NextResponse.json({ success: false, message }, { status });

// Public: streams a file as a download, unless the owner turned downloads off for this link
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token, fileId } = await params;
    const link = await resolveLink(request, token);
    const file = await findFileInLink(link, fileId);

    if (link.shareLink.disableDownloads) throw new LinkAccessError(LINK_ERROR_CODES.DOWNLOADS_DISABLED);

    // Paper docs live in the database and have nothing stored to download
    if (!hasStoredFile(file)) throw new LinkAccessError(LINK_ERROR_CODES.NOT_DOWNLOADABLE);

    let upstream;
    try {
      upstream = await fetchStoredFile(file);
    } catch (error) {
      console.error("Public link download fetch error:", error);
      return jsonError("Could not reach file storage. Please try again.", 503);
    }

    if (!upstream.ok || !upstream.body) return jsonError("Failed to read the stored file", 502);

    const headers = {
      "Content-Type": file.mimeType || upstream.headers.get("content-type") || "application/octet-stream",
      "Content-Disposition": buildContentDisposition("attachment", file.originalName || file.name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    };

    // Lets the browser show download progress; a compressed response is unpacked by fetch, so its length no longer applies
    const length = upstream.headers.get("content-length");
    if (length && !upstream.headers.get("content-encoding")) headers["Content-Length"] = length;

    return new NextResponse(upstream.body, { status: 200, headers });
  } catch (error) {
    return respondWithLinkError(error, "Download public link file");
  }
}