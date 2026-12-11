import { hashPassword, verifyPassword } from "@/utils/auth/hashPassword";
import { OrganizationService } from "@/utils/admin/organizationService";
import Membership from "@/models/Membership";
import Organization from "@/models/Organization";
import {
  LINK_ACCESS_LEVELS,
  LINK_DEFAULT_EXPIRY_DAYS,
  LINK_PASSWORD_MAX_LENGTH,
  LINK_PASSWORD_MIN_LENGTH,
} from "@/utils/constants/publicLinkConstants";

// A date with no time, as a date picker sends it
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// A refusal caused by the settings themselves, safe to show to the owner as it is
export class LinkPolicyError extends Error {}

// A switch must be on or off; anything else is refused instead of guessed
const readSwitch = (value, label) => {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new LinkPolicyError(`${label} must be on or off`);
  return value;
};

// A full date and time is kept as sent; a bare date lasts until the end of that day, so today stays valid
const readExpiry = (value) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" && !(value instanceof Date)) return undefined;

  const text = typeof value === "string" ? value.trim() : value;
  const date = new Date(typeof text === "string" && DATE_ONLY.test(text) ? `${text}T23:59:59.999Z` : text);

  return Number.isNaN(date.getTime()) ? undefined : date;
};

export class LinkPolicy {
  // True when the organization's external sharing setting forbids links anyone can open
  static isPublicLinkBlocked(policy) {
    return policy?.externalSharing === "Email only" || policy?.externalSharing === "Disabled";
  }

  // Validates link settings against the owner's organization policy and normalizes them;
  // the current link's password hash is kept when the owner saves without typing a new one
  static async applyToShareLink(userId, incoming = {}, existing = null) {
    const policy = await OrganizationService.getSecurityPolicyForUser(userId);
    const settings = incoming && typeof incoming === "object" ? incoming : {};

    const accessLevel = settings.accessLevel ?? "anyone";
    if (!LINK_ACCESS_LEVELS.includes(accessLevel)) {
      throw new LinkPolicyError("Choose who can open the link");
    }

    const isExpirationEnabled = readSwitch(settings.isExpirationEnabled, "Expiration");
    const isPasswordEnabled = readSwitch(settings.isPasswordEnabled, "Password protection");
    const disableDownloads = readSwitch(settings.disableDownloads, "Disable downloads");

    if (accessLevel === "anyone" && this.isPublicLinkBlocked(policy)) {
      throw new LinkPolicyError(
        `Your organization's external sharing policy (${policy.externalSharing}) does not allow public links`
      );
    }

    if (policy.linkPassword && !isPasswordEnabled) {
      throw new LinkPolicyError("Your organization requires every share link to have a password");
    }

    if (policy.linkExpiration && !isExpirationEnabled) {
      throw new LinkPolicyError("Your organization requires every share link to have an expiration date");
    }

    // Stored hashed, never in plain text
    let hashedPassword = null;
    if (isPasswordEnabled) {
      const { password } = settings;

      if (password !== undefined && password !== null && password !== "") {
        if (typeof password !== "string") throw new LinkPolicyError("The link password must be text");
        if (password.length < LINK_PASSWORD_MIN_LENGTH) {
          throw new LinkPolicyError(`Link password must be at least ${LINK_PASSWORD_MIN_LENGTH} characters`);
        }
        if (password.length > LINK_PASSWORD_MAX_LENGTH) {
          throw new LinkPolicyError(`Link password can't be longer than ${LINK_PASSWORD_MAX_LENGTH} characters`);
        }
        hashedPassword = await hashPassword(password);
      } else if (existing?.isPasswordEnabled && existing.password) {
        hashedPassword = existing.password;
      } else {
        throw new LinkPolicyError("Enter a password for the link");
      }
    }

    let expirationDate = null;
    if (isExpirationEnabled) {
      const parsed = readExpiry(settings.expirationDate);
      if (parsed === undefined) throw new LinkPolicyError("Choose a valid expiration date");

      // The organization's rule fills a default rather than refusing outright
      expirationDate =
        parsed ?? (policy.linkExpiration ? new Date(Date.now() + LINK_DEFAULT_EXPIRY_DAYS * 86400000) : null);

      if (!expirationDate) throw new LinkPolicyError("Choose an expiration date");
      if (expirationDate <= new Date()) throw new LinkPolicyError("Expiration date must be in the future");
    }

    return {
      accessLevel,
      isExpirationEnabled,
      expirationDate,
      isPasswordEnabled,
      password: hashedPassword,
      disableDownloads,
    };
  }

  // Checked on every visit, so a policy switched on later also closes links made before it
  static async checkPolicyAtVisit(ownerId, shareLink) {
    const policy = await OrganizationService.getSecurityPolicyForUser(ownerId);

    if (shareLink?.accessLevel === "anyone" && this.isPublicLinkBlocked(policy)) {
      return { ok: false, reason: "The owner's organization doesn't allow public links" };
    }

    if (policy.linkPassword && !shareLink?.isPasswordEnabled) {
      return { ok: false, reason: "The owner's organization requires a password on every link" };
    }

    if (policy.linkExpiration && !(shareLink?.isExpirationEnabled && shareLink?.expirationDate)) {
      return { ok: false, reason: "The owner's organization requires every link to expire" };
    }

    return { ok: true };
  }

  // Which of these user ids belong to the owner's organization?
  // Returns a Set of id strings for quick lookups.
  static async getOrgMemberIds(ownerId) {
    let org = await Organization.findOne({ owner: ownerId }).select("_id").lean();

    if (!org) {
      const membership = await Membership.findOne({
        user: ownerId,
        status: "active",
      })
        .sort({ joinedAt: 1 })
        .lean();

      if (membership) {
        org = { _id: membership.organization };
      }
    }

    if (!org) return new Set();

    const memberships = await Membership.find({
      organization: org._id,
      status: "active",
    })
      .select("user")
      .lean();

    return new Set(memberships.map((m) => m.user.toString()));
  }

  // Reject recipients outside the organization when the policy forbids it.
  // Returns the recipients that are allowed through.
  static async filterRecipients(ownerId, userIds = []) {
    const policy = await OrganizationService.getSecurityPolicyForUser(ownerId);

    // These policies allow direct sharing with anyone
    if (policy.externalSharing === "Email and link" || policy.externalSharing === "Email only") {
      return { allowed: userIds, blocked: [] };
    }

    // 'Link only' and 'Disabled' both forbid sharing directly with outsiders
    const memberIds = await this.getOrgMemberIds(ownerId);

    const allowed = [];
    const blocked = [];

    for (const id of userIds) {
      if (memberIds.has(id.toString())) {
        allowed.push(id);
      } else {
        blocked.push(id);
      }
    }

    return { allowed, blocked, policy: policy.externalSharing };
  }

  // Is this share link currently usable? Checks expiry only.
  static checkLinkAvailability(shareLink) {
    if (!shareLink) {
      return { ok: false, reason: "No share link exists for this item" };
    }

    if (shareLink.isExpirationEnabled && shareLink.expirationDate) {
      if (new Date(shareLink.expirationDate) <= new Date()) {
        return { ok: false, reason: "This link has expired" };
      }
    }

    return { ok: true };
  }

  // Verify a submitted password against the stored hash
  static async checkLinkPassword(shareLink, submittedPassword) {
    if (!shareLink?.isPasswordEnabled) {
      return true; // No password required
    }
    if (!submittedPassword || !shareLink.password) {
      return false;
    }
    return verifyPassword(submittedPassword, shareLink.password);
  }
}