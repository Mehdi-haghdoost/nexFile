import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { requireUser } from "@/utils/auth/requireUser";
import File from "@/models/File";
import Folder from "@/models/Folder";
import { OrganizationService } from "@/utils/admin/organizationService";
import { LinkPolicy, LinkPolicyError } from "@/utils/files/linkPolicy";
import { SHARE_ACTIONS, checkItemAccess } from "@/utils/sharing/sharingAccess";
import { buildLinkPath, emptyShareLink, generateLinkToken, toOwnerLink } from "@/utils/sharing/publicLinks";

const ITEM_TYPES = ["file", "folder"];

const jsonError = (message, status) =>
  NextResponse.json({ success: false, message }, { status });

const modelFor = (itemType) => (itemType === "folder" ? Folder : File);

// A body that is not JSON is treated as empty, so the checks below answer it
const readBody = (request) => request.json().catch(() => ({}));

// The body names the item type when there is one, otherwise the query does; a missing type means a file
const readItemType = (request, body) =>
  body?.itemType ?? new URL(request.url).searchParams.get("itemType") ?? "file";

// Only the owner manages a link; everyone else is told no, or not found when they have no access
const checkOwner = async (request, params, itemType) => {
  const { userId, response } = requireUser(request);
  if (response) return { response };

  if (!ITEM_TYPES.includes(itemType)) return { response: jsonError("Unknown item type", 400) };

  const { id } = await params;
  const result = await checkItemAccess(id, itemType, userId, SHARE_ACTIONS.MANAGE, { lean: true });
  if (!result.ok) return { response: jsonError(result.message, result.status) };

  return { userId, item: result.access.item };
};

// The owner's organization rules, so the settings form can lock what the policy requires
const describePolicy = async (userId) => {
  const policy = await OrganizationService.getSecurityPolicyForUser(userId);
  return { ...policy, publicLinksAllowed: !LinkPolicy.isPublicLinkBlocked(policy) };
};

const respond = async (userId, shareLink, { status = 200, message } = {}) =>
  NextResponse.json(
    { success: true, ...(message ? { message } : {}), link: toOwnerLink(shareLink), policy: await describePolicy(userId) },
    { status }
  );

// Settings a refused save explains to the owner; any other error is left for the route's own handler
const applySettings = async (userId, settings, existing) => {
  try {
    return { settings: await LinkPolicy.applyToShareLink(userId, settings, existing) };
  } catch (error) {
    if (error instanceof LinkPolicyError) return { response: jsonError(error.message, 400) };
    throw error;
  }
};

// GET ?itemType=file|folder: the item's link, or null, with the organization's link rules
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { userId, item, response } = await checkOwner(request, params, readItemType(request, null));
    if (response) return response;

    return respond(userId, item.shareLink);
  } catch (error) {
    console.error("Get share link error:", error);
    return jsonError("Failed to load the link", 500);
  }
}

// POST { itemType, settings }: creates the link; { itemType, regenerate: true } gives it a new address
export async function POST(request, { params }) {
  try {
    await connectDB();

    const body = await readBody(request);
    const itemType = readItemType(request, body);

    const { userId, item, response } = await checkOwner(request, params, itemType);
    if (response) return response;

    const Model = modelFor(itemType);
    const current = item.shareLink;
    const now = new Date();

    if (body.regenerate === true) {
      if (!current?.token) return jsonError("This item has no link yet", 404);

      const token = generateLinkToken();

      // Matched on the old token, so two regenerations at once cannot both win
      const updated = await Model.findOneAndUpdate(
        { _id: item._id, isDeleted: false, "shareLink.token": current.token },
        { $set: { "shareLink.token": token, "shareLink.url": buildLinkPath(token), "shareLink.updatedAt": now } },
        { new: true }
      ).lean();

      if (!updated) return jsonError("The link changed in the meantime. Reload and try again.", 409);

      return respond(userId, updated.shareLink, { message: "New link created. The old address no longer works." });
    }

    if (current?.token) return jsonError("This item already has a link", 409);

    // With no settings sent, the link opens for anyone unless the organization forbids it
    const requested = body.settings ?? {
      accessLevel: (await describePolicy(userId)).publicLinksAllowed ? "anyone" : "team",
    };

    const { settings, response: refusal } = await applySettings(userId, requested, null);
    if (refusal) return refusal;

    const token = generateLinkToken();

    // Written only while the item still has no link, so two clicks cannot create two
    const created = await Model.findOneAndUpdate(
      { _id: item._id, isDeleted: false, "shareLink.token": null },
      { $set: { shareLink: { ...settings, token, url: buildLinkPath(token), createdAt: now, updatedAt: now } } },
      { new: true }
    ).lean();

    if (!created) return jsonError("This item already has a link", 409);

    return respond(userId, created.shareLink, { status: 201, message: "Link created" });
  } catch (error) {
    console.error("Create share link error:", error);
    return jsonError("Failed to create the link", 500);
  }
}

// PATCH { itemType, settings }: saves who can open the link, its expiry, password and downloads; the address stays
export async function PATCH(request, { params }) {
  try {
    await connectDB();

    const body = await readBody(request);
    const itemType = readItemType(request, body);

    const { userId, item, response } = await checkOwner(request, params, itemType);
    if (response) return response;

    const current = item.shareLink;
    if (!current?.token) return jsonError("This item has no link yet", 404);

    if (!body.settings || typeof body.settings !== "object") return jsonError("No settings to save", 400);

    const { settings, response: refusal } = await applySettings(userId, body.settings, current);
    if (refusal) return refusal;

    const updates = Object.fromEntries(Object.entries(settings).map(([key, value]) => [`shareLink.${key}`, value]));

    // Matched on the token, so a link deleted or regenerated meanwhile is not silently changed
    const updated = await modelFor(itemType).findOneAndUpdate(
      { _id: item._id, isDeleted: false, "shareLink.token": current.token },
      { $set: { ...updates, "shareLink.updatedAt": new Date() } },
      { new: true }
    ).lean();

    if (!updated) return jsonError("The link changed in the meantime. Reload and try again.", 409);

    return respond(userId, updated.shareLink, { message: "Link settings saved" });
  } catch (error) {
    console.error("Update share link error:", error);
    return jsonError("Failed to save the link settings", 500);
  }
}

// DELETE ?itemType=file|folder: removes the link and every setting it had, so its address stops working
export async function DELETE(request, { params }) {
  try {
    await connectDB();

    const body = await readBody(request);
    const itemType = readItemType(request, body);

    const { userId, item, response } = await checkOwner(request, params, itemType);
    if (response) return response;

    // Deleting a link that is already gone is treated as a success
    if (!item.shareLink?.token) return respond(userId, null, { message: "This item has no link" });

    await modelFor(itemType).updateOne({ _id: item._id, isDeleted: false }, { $set: { shareLink: emptyShareLink() } });

    return respond(userId, null, { message: "Link deleted" });
  } catch (error) {
    console.error("Delete share link error:", error);
    return jsonError("Failed to delete the link", 500);
  }
}