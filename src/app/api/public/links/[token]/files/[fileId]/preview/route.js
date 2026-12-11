import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { LINK_ERROR_CODES } from "@/utils/constants/publicLinkConstants";
import {
  LinkAccessError,
  buildContentDisposition,
  fetchStoredFile,
  findFileInLink,
  getPreviewContentType,
  getPreviewKind,
  resolveLink,
  respondWithLinkError,
} from "@/utils/sharing/publicLinks";

// Even if a preview is opened on its own, it cannot run scripts or load anything from elsewhere
const PREVIEW_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";

// Headers passed on from storage so video and audio can seek
const RANGE_HEADERS = ["content-range", "accept-ranges"];

const jsonError = (message, status) => NextResponse.json({ success: false, message }, { status });

// Public: streams a safe file type for viewing on the page; turning off downloads does not stop previews
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token, fileId } = await params;
    const link = await resolveLink(request, token);
    const file = await findFileInLink(link, fileId);

    const kind = getPreviewKind(file);
    if (!kind) throw new LinkAccessError(LINK_ERROR_CODES.NO_PREVIEW);

    let upstream;
    try {
      upstream = await fetchStoredFile(file, request.headers.get("range"));
    } catch (error) {
      console.error("Preview fetch error:", error);
      return jsonError("Could not reach file storage. Please try again.", 503);
    }

    // A range past the end of the file is answered as storage answered it
    if (upstream.status === 416) return new NextResponse(null, { status: 416 });

    if (!upstream.ok || !upstream.body) return jsonError("Failed to read the stored file", 502);

    const headers = {
      "Content-Type": getPreviewContentType(file, kind),
      "Content-Disposition": buildContentDisposition("inline", file.originalName || file.name),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-store",
    };

    // The browser's PDF viewer does not run inside a sandbox, so PDFs go without it
    if (kind !== "pdf") headers["Content-Security-Policy"] = PREVIEW_CSP;

    RANGE_HEADERS.forEach((name) => {
      const value = upstream.headers.get(name);
      if (value) headers[name === "content-range" ? "Content-Range" : "Accept-Ranges"] = value;
    });

    // A compressed response is unpacked by fetch, so its length no longer applies
    const length = upstream.headers.get("content-length");
    if (length && !upstream.headers.get("content-encoding")) headers["Content-Length"] = length;

    return new NextResponse(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
  } catch (error) {
    return respondWithLinkError(error, "Preview public link file");
  }
}