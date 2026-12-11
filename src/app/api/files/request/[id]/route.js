import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { requireUser } from "@/utils/auth/requireUser";
import { FileRequestError, FileRequestService } from "@/utils/fileRequests/fileRequestService";

const jsonError = (message, status) =>
  NextResponse.json({ success: false, message }, { status });

// A known refusal keeps its status and message; anything else is logged and kept from the browser
const handleError = (error, context, fallback) => {
  if (error instanceof FileRequestError) return jsonError(error.message, error.status);

  console.error(`${context} error:`, error);
  return jsonError(fallback, 500);
};

// PATCH /api/files/request/[id]
// body: { status: 'opened' | 'closed' }
export async function PATCH(request, { params }) {
  try {
    await connectDB();

    const { userId, response } = requireUser(request);
    if (response) return response;

    const { id } = await params;

    // A body that is not JSON is treated as empty, so the status check answers it
    const { status } = await request.json().catch(() => ({}));

    const updated = await FileRequestService.updateStatus(id, userId, status);

    return NextResponse.json({ success: true, request: updated }, { status: 200 });
  } catch (error) {
    return handleError(error, "Update file request", "Failed to update the request. Please try again.");
  }
}

// DELETE /api/files/request/[id]
export async function DELETE(request, { params }) {
  try {
    await connectDB();

    const { userId, response } = requireUser(request);
    if (response) return response;

    const { id } = await params;
    await FileRequestService.deleteRequest(id, userId);

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    return handleError(error, "Delete file request", "Failed to delete the request. Please try again.");
  }
}