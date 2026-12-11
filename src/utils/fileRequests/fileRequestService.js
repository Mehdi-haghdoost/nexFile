import crypto from "crypto";
import cloudinary from "@/lib/cloudinary";
import FileRequest from "@/models/FileRequest";
import Folder from "@/models/Folder";
import { FileService } from "@/utils/files/fileService";
import { hashPassword } from "@/utils/auth/hashPassword";
import { FILE_REQUEST_LIMITS, FILE_REQUEST_STATES } from "@/utils/constants/fileRequestConstants";

// A malformed id never matches a record, so it is refused before any query
const isValidObjectId = (value) => /^[a-f0-9]{24}$/i.test(String(value ?? ""));

// Request tokens are random hex; anything else is refused before a query runs
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

// What a submitter is told when the destination folder is gone
const FOLDER_UNAVAILABLE =
  "This request can no longer accept files. Please contact the person who sent you the link.";

// A refusal with the status to answer and a message safe to show as it is
export class FileRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// An upload the submission then refuses would otherwise sit in storage unreferenced
const discardUploadedAsset = async (uploadResult) => {
  if (!uploadResult?.public_id) return;

  try {
    await cloudinary.uploader.destroy(uploadResult.public_id, {
      resource_type: uploadResult.resource_type || "raw",
    });
  } catch (error) {
    console.error(`Could not discard ${uploadResult.public_id}:`, error.message);
  }
};

// A switch must be on or off; anything else is refused instead of guessed
const readSwitch = (value, label) => {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new FileRequestError(400, `${label} must be on or off`);
  return value;
};

const readTitle = (title) => {
  if (typeof title !== "string" || !title.trim()) throw new FileRequestError(400, "Title is required");

  const trimmed = title.trim();
  if (trimmed.length > FILE_REQUEST_LIMITS.TITLE_MAX) {
    throw new FileRequestError(400, `The title can't be longer than ${FILE_REQUEST_LIMITS.TITLE_MAX} characters`);
  }

  return trimmed;
};

const readDescription = (description) => {
  if (description === undefined || description === null) return "";
  if (typeof description !== "string") throw new FileRequestError(400, "The description must be text");

  const trimmed = description.trim();
  if (trimmed.length > FILE_REQUEST_LIMITS.DESCRIPTION_MAX) {
    throw new FileRequestError(
      400,
      `The description can't be longer than ${FILE_REQUEST_LIMITS.DESCRIPTION_MAX} characters`
    );
  }

  return trimmed;
};

// The form sends { fullDateTime }; a plain date and time string is accepted too
const readDeadline = (hasDeadline, deadline) => {
  if (!hasDeadline) return null;

  const raw = deadline && typeof deadline === "object" ? deadline.fullDateTime : deadline;
  if (raw === undefined || raw === null || raw === "") throw new FileRequestError(400, "Choose a deadline");
  if (typeof raw !== "string") throw new FileRequestError(400, "Choose a valid deadline");

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw new FileRequestError(400, "Choose a valid deadline");
  if (date <= new Date()) throw new FileRequestError(400, "The deadline must be in the future");

  return date;
};

// The form sends { passwordData: { password } }; a plain password field is accepted too
const readPassword = async (hasPassword, data) => {
  if (!hasPassword) return null;

  const password = data.passwordData?.password ?? data.password;
  if (password === undefined || password === null || password === "") {
    throw new FileRequestError(400, "Enter a password for the request");
  }
  if (typeof password !== "string") throw new FileRequestError(400, "The password must be text");

  if (password.length < FILE_REQUEST_LIMITS.PASSWORD_MIN) {
    throw new FileRequestError(400, `The password must be at least ${FILE_REQUEST_LIMITS.PASSWORD_MIN} characters`);
  }
  if (password.length > FILE_REQUEST_LIMITS.PASSWORD_MAX) {
    throw new FileRequestError(400, `The password can't be longer than ${FILE_REQUEST_LIMITS.PASSWORD_MAX} characters`);
  }

  return hashPassword(password);
};

// A sent file's stored name and extension: at most 255 characters with its extension kept, and an extension only when the name has one
export const describeSentFile = (fileName) => {
  const name = String(fileName || "").trim() || "file";
  const match = /\.([A-Za-z0-9]{1,15})$/.exec(name);
  const extension = match && match.index > 0 ? match[1].toLowerCase() : "";

  if (name.length <= FILE_REQUEST_LIMITS.FILE_NAME_MAX) {
    return { name, extension: extension || "file" };
  }

  // Shortened before the extension, so the type still reads at the end
  const suffix = extension ? name.slice(match.index) : "";
  const base = name.slice(0, FILE_REQUEST_LIMITS.FILE_NAME_MAX - suffix.length).trimEnd();

  return { name: `${base}${suffix}`, extension: extension || "file" };
};

// Open, closed by the owner, or expired because the deadline passed
export const getRequestState = (request, now = new Date()) => {
  if (request.status === "closed") return FILE_REQUEST_STATES.CLOSED;
  if (request.hasDeadline && request.deadline && new Date(request.deadline) <= now) return FILE_REQUEST_STATES.EXPIRED;
  return FILE_REQUEST_STATES.OPEN;
};

// One row of the owner's list: no password hash and no submissions
const toRequestRow = (request, folder) => {
  const id = String(request._id);

  return {
    id,
    // Kept until the list hook reads id instead
    _id: id,
    title: request.title,
    description: request.description || "",
    status: request.status,
    state: getRequestState(request),
    hasDeadline: Boolean(request.hasDeadline && request.deadline),
    deadline: request.hasDeadline ? request.deadline || null : null,
    hasPassword: Boolean(request.hasPassword),
    folder: {
      id: String(request.folder),
      name: folder?.name || null,
      isAvailable: Boolean(folder && !folder.isDeleted),
    },
    submittersCount: request.submittersCount || 0,
    uploadsCount: request.uploadsCount || 0,
    token: request.token,
    createdAt: request.createdAt || null,
    updatedAt: request.updatedAt || null,
  };
};

// The status filter as a query: Opened leaves out expired requests, Closed takes them in
const filterQuery = (filter, now) => {
  const expired = { hasDeadline: true, deadline: { $lte: now } };

  if (filter === "Opened") {
    return { status: "opened", $or: [{ hasDeadline: { $ne: true } }, { deadline: null }, { deadline: { $gt: now } }] };
  }

  if (filter === "Closed") return { $or: [{ status: "closed" }, expired] };

  return {};
};

export class FileRequestService {
  // Create a new file request and generate its public token
  static async createRequest(data, ownerId) {
    const body = data && typeof data === "object" ? data : {};

    const title = readTitle(body.title);
    const description = readDescription(body.description);
    const hasDeadline = readSwitch(body.hasDeadline, "Deadline");
    const hasPassword = readSwitch(body.hasPassword, "Password");
    const deadline = readDeadline(hasDeadline, body.deadline);

    if (!body.folderId) throw new FileRequestError(400, "Choose a folder for the files");
    if (!isValidObjectId(body.folderId)) throw new FileRequestError(404, "Folder not found");

    // Only the owner's own active folders can receive requests
    const folder = await Folder.findOne({ _id: body.folderId, owner: ownerId, isDeleted: false })
      .select("name isDeleted")
      .lean();

    if (!folder) throw new FileRequestError(404, "Folder not found");

    // Hashed last, so a refused request never pays for it
    const hashedPassword = await readPassword(hasPassword, body);
    const token = crypto.randomBytes(12).toString("hex");

    const created = await FileRequest.create({
      title,
      description,
      owner: ownerId,
      folder: folder._id,
      token,
      hasDeadline,
      deadline,
      hasPassword,
      password: hashedPassword,
    });

    return toRequestRow(created, folder);
  }

  // List the owner's requests as rows, filtered by what their status means now
  static async getUserRequests(ownerId, { filter = "All" } = {}) {
    const now = new Date();

    const requests = await FileRequest.find({ owner: ownerId, ...filterQuery(filter, now) })
      .sort({ createdAt: -1 })
      .select("-password -submissions")
      .lean();

    const folderIds = [...new Set(requests.map((request) => String(request.folder)))].filter(isValidObjectId);

    // One lookup for every destination folder, so the list can say which are gone
    const folders = folderIds.length
      ? await Folder.find({ _id: { $in: folderIds }, owner: ownerId }).select("name isDeleted").lean()
      : [];

    const byId = new Map(folders.map((folder) => [String(folder._id), folder]));

    return requests.map((request) => toRequestRow(request, byId.get(String(request.folder))));
  }

  // The owner's request, or a 404 for anyone else and for malformed ids
  static async findOwnRequest(requestId, ownerId) {
    if (!isValidObjectId(requestId)) throw new FileRequestError(404, "File request not found");

    const request = await FileRequest.findOne({ _id: requestId, owner: ownerId });
    if (!request) throw new FileRequestError(404, "File request not found");

    return request;
  }

  // Open or close a request; an expired one or one whose folder is gone cannot be reopened
  static async updateStatus(requestId, ownerId, status) {
    if (!["opened", "closed"].includes(status)) throw new FileRequestError(400, "Choose open or closed");

    const request = await this.findOwnRequest(requestId, ownerId);
    const folder = await this.getOpenFolder(request);

    if (status === "opened") {
      if (request.hasDeadline && request.deadline && new Date(request.deadline) <= new Date()) {
        throw new FileRequestError(409, "The deadline for this request has passed, so it can't be reopened");
      }

      if (!folder) throw new FileRequestError(409, "This request's folder is no longer available, so it can't be reopened");
    }

    request.status = status;
    await request.save();

    return toRequestRow(request, folder);
  }

  // Permanently remove a request. Submitted files remain in their folder
  // because they belong to the owner rather than to the request
  static async deleteRequest(requestId, ownerId) {
    if (!isValidObjectId(requestId)) throw new FileRequestError(404, "File request not found");

    const request = await FileRequest.findOneAndDelete({ _id: requestId, owner: ownerId });
    if (!request) throw new FileRequestError(404, "File request not found");

    return request;
  }

  // Why a request is not accepting files, or null when it is
  static getClosedReason(request) {
    if (request.status === "closed") {
      return "This request is closed and is no longer accepting files";
    }

    if (getRequestState(request) === FILE_REQUEST_STATES.EXPIRED) {
      return "The deadline for this request has passed";
    }

    return null;
  }

  // Public info for the landing page, with no owner or password data exposed; a missing folder reads as closed
  static async getPublicRequest(token) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw new FileRequestError(404, "Request not found");
    }

    const request = await FileRequest.findOne({ token });
    if (!request) throw new FileRequestError(404, "Request not found");

    const closedReason =
      this.getClosedReason(request) || ((await this.getOpenFolder(request)) ? null : FOLDER_UNAVAILABLE);

    return {
      request,
      closedReason,
      publicInfo: {
        title: request.title,
        description: request.description,
        hasDeadline: request.hasDeadline,
        deadline: request.deadline,
        isPasswordRequired: request.hasPassword,
        // A submitter only needs to know whether the request is closed
        closedReason,
      },
    };
  }

  // Recheck the destination because a request can outlive its folder
  static async getOpenFolder(request) {
    return Folder.findOne({
      _id: request.folder,
      owner: request.owner,
      isDeleted: false,
    });
  }

  // Record a public submission as a real file in the destination folder
  static async recordSubmission(request, { submitterName, uploadResult, originalFile }) {
    const folder = await this.getOpenFolder(request);

    // Avoid creating a file that points to an unavailable folder
    if (!folder) {
      await discardUploadedAsset(uploadResult);
      throw new FileRequestError(409, FOLDER_UNAVAILABLE);
    }

    const { name, extension } = describeSentFile(originalFile.name);
    let fileDoc;

    try {
      fileDoc = await FileService.createFile(
        {
          name,
          originalName: name,
          mimeType: originalFile.type || "application/octet-stream",
          size: originalFile.size,
          extension,
          folder: request.folder,
          cloudinaryId: uploadResult.public_id,
          url: uploadResult.url,
          secureUrl: uploadResult.secure_url,
          metadata: {
            width: uploadResult.width,
            height: uploadResult.height,
            format: uploadResult.format,
            resourceType: uploadResult.resource_type,
          },
          // Keep the sender on the file itself so the ledger can be rebuilt from files
          submission: {
            fileRequest: request._id,
            submitterName,
          },
        },
        request.owner
      );
    } catch (error) {
      // Remove the uploaded asset if its database record cannot be created
      await discardUploadedAsset(uploadResult);
      throw error;
    }

    // Count unique submitters separately from the number of uploaded files
    const isNewSubmitter = !(request.submissions || []).some(
      (submission) => (submission.submitterName || "").toLowerCase() === submitterName.toLowerCase()
    );

    try {
      // Atomically update the submission ledger and its counters
      await FileRequest.updateOne(
        { _id: request._id },
        {
          $push: {
            submissions: {
              submitterName,
              file: fileDoc._id,
              fileName: name,
              fileSize: originalFile.size,
            },
          },
          $inc: {
            uploadsCount: 1,
            ...(isNewSubmitter ? { submittersCount: 1 } : {}),
          },
        }
      );
    } catch (error) {
      // The file already exists; log ledger failures for later reconciliation
      console.error(
        `Submission ledger not updated for request ${request._id}, file ${fileDoc._id}:`,
        error.message
      );
    }

    return fileDoc;
  }
}