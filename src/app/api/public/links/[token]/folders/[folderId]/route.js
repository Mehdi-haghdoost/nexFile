import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import {
  findFolderInLink,
  listFolderContents,
  resolveLink,
  respondWithLinkError,
} from "@/utils/sharing/publicLinks";

// Public: one folder of a folder link, with its breadcrumb from the linked folder and what it holds
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token, folderId } = await params;
    const link = await resolveLink(request, token);
    const { folder, breadcrumb } = await findFolderInLink(link, folderId);
    const contents = await listFolderContents(link, folder);

    return NextResponse.json(
      { success: true, folder: { id: String(folder._id), name: folder.name }, breadcrumb, ...contents },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return respondWithLinkError(error, "List public link folder");
  }
}