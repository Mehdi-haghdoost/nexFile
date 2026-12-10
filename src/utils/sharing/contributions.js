import File from "@/models/File";
import Folder from "@/models/Folder";
import User from "@/models/User";
import { FolderService } from "@/utils/folders/folderService";
import { SHARE_ACTIONS, canPerform, getItemAccess } from "@/utils/sharing/sharingAccess";

// Where a new file or folder goes and whose it becomes: the caller's own, or the owner's when added to a shared folder they can edit
export const resolveAddTarget = async (folderId, userId) => {
  // No folder means the caller's own root level
  if (!folderId) return { ok: true, ownerId: userId, addedBy: null, access: null };

  const access = await getItemAccess(folderId, "folder", userId, { lean: true });

  // Someone without access is never told whether the folder exists
  if (!access) return { ok: false, status: 404, message: "Folder not found" };

  if (access.isOwner) return { ok: true, ownerId: userId, addedBy: null, access };

  if (!canPerform(access.role, SHARE_ACTIONS.EDIT)) {
    return { ok: false, status: 403, message: "You can view this folder but not add to it" };
  }

  // The folder's owner owns what is added, so it counts toward their storage and stays with their folder
  return { ok: true, ownerId: access.item.owner, addedBy: userId, access };
};

// Whether someone who does not own an item may move it to the owner's trash: they added it and can still edit where it is
export const canTrashAddedItem = (access, userId) =>
  Boolean(
    access &&
      !access.isOwner &&
      access.item.addedBy &&
      String(access.item.addedBy) === String(userId) &&
      canPerform(access.role, SHARE_ACTIONS.EDIT)
  );

// Whether anything active inside a folder was put there by someone other than this person, the owner included
export const hasContentFromOthers = async (folder, userId) => {
  const descendantIds = await FolderService.getDescendantFolderIds(folder._id, folder.owner);
  const notTheirs = { owner: folder.owner, isDeleted: false, addedBy: { $ne: userId } };

  const [otherFolder, otherFile] = await Promise.all([
    descendantIds.length ? Folder.exists({ _id: { $in: descendantIds }, ...notTheirs }) : null,
    File.exists({ folder: { $in: [folder._id, ...descendantIds] }, ...notTheirs }),
  ]);

  return Boolean(otherFolder || otherFile);
};

// Looks up who added a batch of items in one query, and returns how to describe each one: null for the owner's own
export const loadAddedBy = async (items, userId) => {
  const ids = [...new Set(items.map((item) => item.addedBy).filter(Boolean).map(String))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("name").lean() : [];
  const names = new Map(users.map((user) => [String(user._id), user.name]));

  return (item) =>
    item.addedBy
      ? {
          id: String(item.addedBy),
          name: names.get(String(item.addedBy)) || "Someone",
          isYou: String(item.addedBy) === String(userId),
        }
      : null;
};