import crypto from "crypto";
import jwt from "jsonwebtoken";
import { NextResponse } from "next/server";
import File from "@/models/File";
import Folder from "@/models/Folder";
import User from "@/models/User";
import { verifyAccessToken } from "@/utils/auth/tokenManager";
import { LinkPolicy } from "@/utils/files/linkPolicy";
import { MAX_FOLDER_DEPTH, isValidObjectId, resolveRole } from "@/utils/sharing/sharingAccess";
import {
  LINK_ACCESS_COOKIE,
  LINK_ACCESS_TTL_SECONDS,
  LINK_ERROR_CODES,
  LINK_FOLDER_LIST_LIMIT,
  LINK_TOKEN_BYTES,
  PUBLIC_LINK_API_PATH,
  PUBLIC_LINK_PATH,
} from "@/utils/constants/publicLinkConstants";

const MASTER_SECRET =
  process.env.NEXTAUTH_SECRET || "nexfile-dev-secret-key-2024-change-in-production";

// Derived key so a link access token can never verify as a session or transfer token
const ACCESS_KEY = crypto.createHash("sha256").update(`${MASTER_SECRET}:link-access`).digest();

// Tokens are base64url; anything else is refused before a query runs
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

// What each refusal answers with: the status, and a message safe to show to anyone
const LINK_ERRORS = {
  [LINK_ERROR_CODES.NOT_FOUND]: [404, "This link doesn't exist or was deleted"],
  [LINK_ERROR_CODES.EXPIRED]: [410, "This link has expired"],
  [LINK_ERROR_CODES.POLICY_BLOCKED]: [403, "This link is turned off by the owner's organization"],
  [LINK_ERROR_CODES.SIGN_IN_REQUIRED]: [401, "Sign in to open this link"],
  [LINK_ERROR_CODES.NO_ACCESS]: [403, "Your account doesn't have access to this link"],
  [LINK_ERROR_CODES.PASSWORD_REQUIRED]: [401, "Enter the password to open this link"],
  [LINK_ERROR_CODES.NOT_IN_LINK]: [404, "That item isn't part of this link"],
  [LINK_ERROR_CODES.DOWNLOADS_DISABLED]: [403, "Downloads are turned off for this link"],
  [LINK_ERROR_CODES.NOT_DOWNLOADABLE]: [400, "This file can't be downloaded"],
  [LINK_ERROR_CODES.NO_PREVIEW]: [415, "This file type can't be previewed"],
};

// Types previewed as they are; everything else is downloaded or shown as plain text
const MEDIA_PREVIEW_TYPES = {
  image: ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"],
  video: ["video/mp4", "video/webm", "video/ogg"],
  audio: ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/webm", "audio/aac", "audio/mp4", "audio/x-m4a"],
};

const TEXT_PREVIEW_TYPES = ["text/plain", "text/csv", "text/markdown", "application/json"];
const TEXT_PREVIEW_EXTENSIONS = ["txt", "csv", "md", "json", "log"];

// Fields a folder listing reads for each file
const PUBLIC_FILE_FIELDS = "name originalName mimeType extension size updatedAt url secureUrl";

// Characters a plain filename= value cannot carry; the full name travels in filename*
const UNSAFE_FILENAME_CHARS = /[^\x20-\x7e]|["\\]/g;

// A refusal with its code, status and message, answered as it is by every public link route
export class LinkAccessError extends Error {
  constructor(code, message) {
    const [status, fallback] = LINK_ERRORS[code] || [500, "Something went wrong"];
    super(message || fallback);
    this.code = code;
    this.status = status;
  }
}

// A known refusal keeps its status and message; anything else is logged and kept from the visitor
export const respondWithLinkError = (error, context) => {
  if (error instanceof LinkAccessError) {
    return NextResponse.json(
      { success: false, code: error.code, message: error.message },
      { status: error.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  console.error(`${context} error:`, error);
  return NextResponse.json({ success: false, message: "Something went wrong. Please try again." }, { status: 500 });
};

export const generateLinkToken = () => crypto.randomBytes(LINK_TOKEN_BYTES).toString("base64url");

export const buildLinkPath = (token) => `${PUBLIC_LINK_PATH}/${token}`;

// Scopes the access cookie to one link's routes, so unlocking one link never unlocks another
export const getLinkAccessCookiePath = (token) => `${PUBLIC_LINK_API_PATH}/${token}`;

// Changes whenever the password does, since every new hash has a fresh salt
const passwordFingerprint = (shareLink) =>
  crypto.createHash("sha256").update(String(shareLink?.password || "")).digest("hex").slice(0, 16);

// A short-lived proof that the password for this link, as it is now, was entered
export const signLinkAccess = (token, shareLink) =>
  jwt.sign({ type: "link_access", token, pw: passwordFingerprint(shareLink) }, ACCESS_KEY, {
    expiresIn: LINK_ACCESS_TTL_SECONDS,
  });

// Accepted only for the same token and the same password, so regenerating or changing the password locks it again
export const verifyLinkAccess = (cookie, token, shareLink) => {
  if (!cookie) return false;

  try {
    const payload = jwt.verify(cookie, ACCESS_KEY);
    return payload.type === "link_access" && payload.token === token && payload.pw === passwordFingerprint(shareLink);
  } catch {
    return false;
  }
};

// httpOnly and path-scoped so the proof never reaches scripts or another link
export const setLinkAccessCookie = (response, token, shareLink) => {
  response.cookies.set(LINK_ACCESS_COOKIE, signLinkAccess(token, shareLink), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: getLinkAccessCookiePath(token),
    maxAge: LINK_ACCESS_TTL_SECONDS,
  });

  return response;
};

// The signed-in visitor, if any; public routes never require a session
export const getVisitorId = (request) => {
  const token = request.cookies.get("token")?.value;
  if (!token) return null;

  const decoded = verifyAccessToken(token);
  return decoded?.userId && isValidObjectId(decoded.userId) ? String(decoded.userId) : null;
};

// The active file or folder behind a token, or null
const findLinkedItem = async (token) => {
  const filter = { "shareLink.token": token, isDeleted: false };

  const file = await File.findOne(filter).lean();
  if (file) return { item: file, itemType: "file" };

  const folder = await Folder.findOne(filter).lean();
  return folder ? { item: folder, itemType: "folder" } : null;
};

// Anyone passes; the other levels need a signed-in visitor the link was meant for
const checkAccessLevel = async (item, itemType, shareLink, visitorId) => {
  const level = shareLink.accessLevel || "anyone";
  if (level === "anyone") return;

  if (!visitorId) throw new LinkAccessError(LINK_ERROR_CODES.SIGN_IN_REQUIRED);
  if (String(item.owner) === visitorId) return;

  // The item, or a folder above it, is shared with the visitor
  if (level === "invited" && (await resolveRole(item, itemType, visitorId))) return;

  // The visitor is an active member of the owner's organization
  if (level === "team" && (await LinkPolicy.getOrgMemberIds(item.owner)).has(visitorId)) return;

  throw new LinkAccessError(LINK_ERROR_CODES.NO_ACCESS);
};

// Every check a visit passes, in order: the link exists, has not expired, the policy allows it, the visitor may open it, and it is unlocked
export const resolveLink = async (request, token, { requireUnlocked = true } = {}) => {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    throw new LinkAccessError(LINK_ERROR_CODES.NOT_FOUND);
  }

  const found = await findLinkedItem(token);
  if (!found) throw new LinkAccessError(LINK_ERROR_CODES.NOT_FOUND);

  const { item, itemType } = found;
  const shareLink = item.shareLink || {};

  if (!LinkPolicy.checkLinkAvailability(shareLink).ok) throw new LinkAccessError(LINK_ERROR_CODES.EXPIRED);

  const policyCheck = await LinkPolicy.checkPolicyAtVisit(item.owner, shareLink);
  if (!policyCheck.ok) throw new LinkAccessError(LINK_ERROR_CODES.POLICY_BLOCKED, policyCheck.reason);

  const visitorId = getVisitorId(request);
  await checkAccessLevel(item, itemType, shareLink, visitorId);

  const isUnlocked =
    !shareLink.isPasswordEnabled ||
    verifyLinkAccess(request.cookies.get(LINK_ACCESS_COOKIE)?.value, token, shareLink);

  if (requireUnlocked && !isUnlocked) throw new LinkAccessError(LINK_ERROR_CODES.PASSWORD_REQUIRED);

  return { token, item, itemType, shareLink, visitorId, isUnlocked };
};

// The folders from the linked folder down to this one, or null when it lies outside the link
const pathFromLinkRoot = async (link, folderId) => {
  const rootId = String(link.item._id);
  const chain = [];
  const visited = new Set();
  let currentId = folderId;

  for (let depth = 0; currentId && depth <= MAX_FOLDER_DEPTH; depth += 1) {
    const key = String(currentId);
    if (key === rootId) return [link.item, ...chain.reverse()];
    if (visited.has(key)) return null;
    visited.add(key);

    // Only the owner's own active folders, the same ones that pass access down
    const folder = await Folder.findOne({ _id: currentId, owner: link.item.owner, isDeleted: false })
      .select("name parentFolder")
      .lean();

    if (!folder) return null;

    chain.push(folder);
    currentId = folder.parentFolder;
  }

  return null;
};

// A folder inside a folder link, with its breadcrumb starting at the linked folder
export const findFolderInLink = async (link, folderId) => {
  if (link.itemType !== "folder" || !isValidObjectId(folderId)) {
    throw new LinkAccessError(LINK_ERROR_CODES.NOT_IN_LINK);
  }

  const path = await pathFromLinkRoot(link, folderId);
  if (!path) throw new LinkAccessError(LINK_ERROR_CODES.NOT_IN_LINK);

  return {
    folder: path[path.length - 1],
    breadcrumb: path.map((entry) => ({ id: String(entry._id), name: entry.name })),
  };
};

// The linked file itself, or a file anywhere inside a folder link
export const findFileInLink = async (link, fileId) => {
  if (!isValidObjectId(fileId)) throw new LinkAccessError(LINK_ERROR_CODES.NOT_IN_LINK);

  if (link.itemType === "file") {
    if (String(link.item._id) !== String(fileId)) throw new LinkAccessError(LINK_ERROR_CODES.NOT_IN_LINK);
    return link.item;
  }

  const file = await File.findOne({ _id: fileId, owner: link.item.owner, isDeleted: false }).lean();
  if (!file?.folder || !(await pathFromLinkRoot(link, file.folder))) {
    throw new LinkAccessError(LINK_ERROR_CODES.NOT_IN_LINK);
  }

  return file;
};

export const isPaperDoc = (file) => file?.mimeType === "application/paper";

export const hasStoredFile = (file) => Boolean(file?.secureUrl || file?.url);

// How a file is previewed on the public page, or null when it is only downloaded
export const getPreviewKind = (file) => {
  if (!file || isPaperDoc(file) || !hasStoredFile(file)) return null;

  const mimeType = String(file.mimeType || "").toLowerCase();
  const extension = String(file.extension || "").toLowerCase();

  if (mimeType === "application/pdf" || extension === "pdf") return "pdf";

  for (const [kind, types] of Object.entries(MEDIA_PREVIEW_TYPES)) {
    if (types.includes(mimeType)) return kind;
  }

  if (TEXT_PREVIEW_TYPES.includes(mimeType) || TEXT_PREVIEW_EXTENSIONS.includes(extension)) return "text";

  return null;
};

// The type a preview is served as, chosen here and never taken from storage
export const getPreviewContentType = (file, kind) => {
  if (kind === "pdf") return "application/pdf";
  if (kind === "text") return "text/plain; charset=utf-8";

  const mimeType = String(file.mimeType).toLowerCase();
  return mimeType === "audio/mp3" ? "audio/mpeg" : mimeType;
};

// What a visitor learns about a file; storage addresses are never included
export const toPublicFile = (file, shareLink) => ({
  id: String(file._id),
  name: isPaperDoc(file) ? file.name : file.originalName || file.name,
  extension: file.extension || "",
  mimeType: file.mimeType || null,
  // A paper doc has no stored size worth showing
  size: isPaperDoc(file) ? null : file.size ?? null,
  updatedAt: file.updatedAt || null,
  isPaper: isPaperDoc(file),
  previewKind: getPreviewKind(file),
  canDownload: !shareLink?.disableDownloads && hasStoredFile(file),
});

// The subfolders and files directly inside one folder of a folder link
export const listFolderContents = async (link, folder) => {
  const filter = { owner: link.item.owner, isDeleted: false };
  const byName = { locale: "en", strength: 2, numericOrdering: true };

  // One extra row is read to tell whether the list was cut short
  const [folders, files] = await Promise.all([
    Folder.find({ ...filter, parentFolder: folder._id })
      .sort({ name: 1 })
      .collation(byName)
      .limit(LINK_FOLDER_LIST_LIMIT + 1)
      .select("name updatedAt")
      .lean(),
    File.find({ ...filter, folder: folder._id })
      .sort({ name: 1 })
      .collation(byName)
      .limit(LINK_FOLDER_LIST_LIMIT + 1)
      .select(PUBLIC_FILE_FIELDS)
      .lean(),
  ]);

  return {
    folders: folders.slice(0, LINK_FOLDER_LIST_LIMIT).map((entry) => ({
      id: String(entry._id),
      name: entry.name,
      updatedAt: entry.updatedAt || null,
    })),
    files: files.slice(0, LINK_FOLDER_LIST_LIMIT).map((file) => toPublicFile(file, link.shareLink)),
    truncated: folders.length > LINK_FOLDER_LIST_LIMIT || files.length > LINK_FOLDER_LIST_LIMIT,
  };
};

// What the public page shows; nothing about the item itself until the link is unlocked
export const describeLink = async (link) => {
  const { item, itemType, shareLink, isUnlocked } = link;

  const base = {
    itemType,
    accessLevel: shareLink.accessLevel || "anyone",
    needsPassword: Boolean(shareLink.isPasswordEnabled),
    isUnlocked,
    disableDownloads: Boolean(shareLink.disableDownloads),
    expiresAt: shareLink.isExpirationEnabled ? shareLink.expirationDate || null : null,
  };

  if (!isUnlocked) return { ...base, sharedBy: null, item: null };

  const owner = await User.findById(item.owner).select("name").lean();

  return {
    ...base,
    sharedBy: owner?.name || "Someone",
    item:
      itemType === "folder"
        ? { id: String(item._id), name: item.name, type: "folder" }
        : { ...toPublicFile(item, shareLink), type: "file" },
  };
};

// Reads a stored file, passing a range on so video and audio can seek
export const fetchStoredFile = (file, range = null) =>
  fetch(file.secureUrl || file.url, range ? { headers: { Range: range } } : undefined);

// An inline or attachment header that keeps non-Latin names intact in every browser
export const buildContentDisposition = (disposition, fileName) => {
  const name = fileName || "download";
  const fallback = name.replace(UNSAFE_FILENAME_CHARS, "_") || "download";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

// The owner's view of a link, without the password hash; null when the item has none
export const toOwnerLink = (shareLink) => {
  if (!shareLink?.token) return null;

  return {
    path: buildLinkPath(shareLink.token),
    accessLevel: shareLink.accessLevel || "anyone",
    isExpirationEnabled: Boolean(shareLink.isExpirationEnabled),
    expirationDate: shareLink.isExpirationEnabled ? shareLink.expirationDate || null : null,
    isPasswordEnabled: Boolean(shareLink.isPasswordEnabled),
    disableDownloads: Boolean(shareLink.disableDownloads),
    createdAt: shareLink.createdAt || null,
    updatedAt: shareLink.updatedAt || null,
  };
};

// The link settings an item goes back to when its link is deleted, matching the model's defaults
export const emptyShareLink = () => ({
  url: null,
  token: null,
  accessLevel: "anyone",
  isExpirationEnabled: false,
  expirationDate: null,
  isPasswordEnabled: false,
  password: null,
  disableDownloads: false,
  createdAt: null,
  updatedAt: null,
});