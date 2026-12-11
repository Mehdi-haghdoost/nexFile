import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { verifyPassword } from "@/utils/auth/hashPassword";
import { FileRequestError, FileRequestService } from "@/utils/fileRequests/fileRequestService";
import {
  describeUploadError,
  resolveResourceType,
  sanitizePublicId,
  uploadBuffer,
} from "@/utils/files/cloudinaryUpload";
import {
  REQUEST_ACCESS_COOKIE,
  REQUEST_ACCESS_TTL_SECONDS,
  getRequestAccessCookiePath,
  signRequestAccess,
  verifyRequestAccess,
} from "@/utils/fileRequests/fileRequestAccess";
import {
  checkTransferLockout,
  clearFailedAttempts,
  getClientHash,
  registerFailedAttempt,
} from "@/utils/transfers/transferRateLimit";
import { FILE_REQUEST_LIMITS } from "@/utils/constants/fileRequestConstants";

const jsonError = (message, status, code) =>
  NextResponse.json({ success: false, message, ...(code ? { code } : {}) }, { status });

// A known refusal keeps its status and message; anything else is logged and kept from the submitter
const handleError = (error, context, fallback) => {
  if (error instanceof FileRequestError) return jsonError(error.message, error.status);

  console.error(`${context} error:`, error);
  return jsonError(fallback, 500);
};

const minutes = (count) => `${count} ${count === 1 ? "minute" : "minutes"}`;

// Public: what the landing page shows before anything is submitted
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token } = await params;
    const { request: fileRequest, publicInfo } = await FileRequestService.getPublicRequest(token);

    // An unlocked submitter skips the password form on their next visit
    const isUnlocked =
      !fileRequest.hasPassword ||
      verifyRequestAccess(request.cookies.get(REQUEST_ACCESS_COOKIE)?.value, fileRequest._id);

    return NextResponse.json({
      success: true,
      request: { ...publicInfo, isUnlocked },
    });
  } catch (error) {
    return handleError(error, "Get public file request", "Failed to load the request. Please try again.");
  }
}

// Verifies the request's password and grants access through a scoped cookie
export async function PUT(request, { params }) {
  try {
    await connectDB();

    const { token } = await params;
    const { request: fileRequest } = await FileRequestService.getPublicRequest(token);

    if (!fileRequest.hasPassword) {
      return NextResponse.json({ success: true });
    }

    // The transfer lockout counts per request and client, so a locked client cannot keep guessing
    const clientHash = getClientHash(request);
    const lockout = await checkTransferLockout(fileRequest._id, clientHash);

    if (lockout.isLocked) {
      return jsonError(`Too many attempts. Try again in ${minutes(lockout.minutesLeft)}.`, 429, "LOCKED_OUT");
    }

    const { password } = await request.json().catch(() => ({}));

    if (typeof password !== "string" || !password) {
      return jsonError("Password is required", 400);
    }

    const isValid =
      password.length <= FILE_REQUEST_LIMITS.PASSWORD_MAX && (await verifyPassword(password, fileRequest.password));

    if (!isValid) {
      const attempt = await registerFailedAttempt(fileRequest._id, clientHash);

      return attempt.isLocked
        ? jsonError(`Too many attempts. Try again in ${minutes(attempt.minutesLeft)}.`, 429, "LOCKED_OUT")
        : jsonError(
            `Incorrect password. ${attempt.attemptsLeft} ${attempt.attemptsLeft === 1 ? "attempt" : "attempts"} left.`,
            401,
            "WRONG_PASSWORD"
          );
    }

    await clearFailedAttempts(fileRequest._id, clientHash);

    const response = NextResponse.json({ success: true });

    // httpOnly and path-scoped so the proof never reaches scripts or another request
    response.cookies.set(REQUEST_ACCESS_COOKIE, signRequestAccess(fileRequest._id), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: getRequestAccessCookiePath(token),
      maxAge: REQUEST_ACCESS_TTL_SECONDS,
    });

    return response;
  } catch (error) {
    return handleError(error, "Unlock file request", "Failed to unlock the request. Please try again.");
  }
}

// Accepts a file from the public link and stores it in the request's folder
export async function POST(request, { params }) {
  try {
    await connectDB();

    const { token } = await params;
    const { request: fileRequest, closedReason } = await FileRequestService.getPublicRequest(token);

    // Closed, expired or without its folder; checked here rather than only in the page, which a submitter can bypass
    if (closedReason) return jsonError(closedReason, 403);

    if (fileRequest.hasPassword) {
      const accessToken = request.cookies.get(REQUEST_ACCESS_COOKIE)?.value;

      if (!verifyRequestAccess(accessToken, fileRequest._id)) {
        return jsonError("Enter the password before uploading", 401);
      }
    }

    const formData = await request.formData().catch(() => null);
    if (!formData) return jsonError("Choose a file to send", 400);

    const file = formData.get("file");
    const submitterName = (formData.get("submitterName") || "").toString().trim();

    if (!submitterName) return jsonError("Your name is required", 400);

    // A text field named "file" is not a file
    if (!file || typeof file === "string" || file.size === 0) return jsonError("Choose a file to send", 400);

    if (file.size > FILE_REQUEST_LIMITS.MAX_FILE_BYTES) {
      return jsonError("File size exceeds the 100MB limit", 400);
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    // Stored under the owner's folder, since the file becomes theirs on arrival
    const uploadResult = await uploadBuffer(buffer, {
      folder: `nexfile/${fileRequest.owner}/${fileRequest.folder}`,
      resource_type: resolveResourceType(file.type),
      public_id: `${Date.now()}-${sanitizePublicId(file.name || "file")}`,
    });

    await FileRequestService.recordSubmission(fileRequest, {
      submitterName: submitterName.slice(0, FILE_REQUEST_LIMITS.SUBMITTER_NAME_MAX).trim(),
      uploadResult,
      originalFile: file,
    });

    return NextResponse.json({ success: true, message: "File sent" }, { status: 201 });
  } catch (error) {
    if (error instanceof FileRequestError) return jsonError(error.message, error.status);

    console.error("File request submission error:", error);

    // A dropped connection is worth saying plainly, since retrying may work
    return jsonError(describeUploadError(error), 500);
  }
}