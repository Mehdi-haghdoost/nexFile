import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import {
  findFileInLink,
  isPaperDoc,
  resolveLink,
  respondWithLinkError,
  toPublicFile,
} from "@/utils/sharing/publicLinks";

// Public: one file of a link, with the text of a paper doc so the page can show it read-only
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token, fileId } = await params;
    const link = await resolveLink(request, token);
    const file = await findFileInLink(link, fileId);

    return NextResponse.json(
      {
        success: true,
        file: toPublicFile(file, link.shareLink),
        content: isPaperDoc(file) ? file.content || "" : null,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return respondWithLinkError(error, "Get public link file");
  }
}