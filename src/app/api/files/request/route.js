import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { requireUser } from "@/utils/auth/requireUser";
import { FileRequestError, FileRequestService } from "@/utils/fileRequests/fileRequestService";
import { FILE_REQUEST_FILTERS } from "@/utils/constants/fileRequestConstants";

const FILTER_VALUES = FILE_REQUEST_FILTERS.map((option) => option.value);

const jsonError = (message, status) =>
  NextResponse.json({ success: false, message }, { status });

// A known refusal keeps its status and message; anything else is logged and kept from the browser
const handleError = (error, context, fallback) => {
  if (error instanceof FileRequestError) return jsonError(error.message, error.status);

  console.error(`${context} error:`, error);
  return jsonError(fallback, 500);
};

// POST /api/files/request
// Creates a new file request and returns its token for building the link
export async function POST(request) {
  try {
    await connectDB();

    const { userId, response } = requireUser(request);
    if (response) return response;

    // A body that is not JSON is treated as empty, so the checks answer it
    const body = await request.json().catch(() => ({}));
    const created = await FileRequestService.createRequest(body, userId);

    return NextResponse.json({ success: true, request: created }, { status: 201 });
  } catch (error) {
    return handleError(error, "Create file request", "Failed to create the request. Please try again.");
  }
}

// GET /api/files/request?filter=All|Opened|Closed
// Lists the current user's file requests
export async function GET(request) {
  try {
    await connectDB();

    const { userId, response } = requireUser(request);
    if (response) return response;

    const filter = new URL(request.url).searchParams.get("filter") || "All";
    if (!FILTER_VALUES.includes(filter)) return jsonError("Unknown filter", 400);

    const requests = await FileRequestService.getUserRequests(userId, { filter });

    return NextResponse.json({ success: true, requests }, { status: 200 });
  } catch (error) {
    return handleError(error, "List file requests", "Failed to load requests. Please try again.");
  }
}