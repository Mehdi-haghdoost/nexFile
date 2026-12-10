// Roles that may rename an item and edit its content
const EDIT_ROLES = ["owner", "admin", "edit"];

// How the caller's access is described to them
const ROLE_LABELS = {
  owner: "Owner",
  admin: "Admin",
  edit: "Can edit",
  view: "Can view",
};

// The caller's role on a listed item; lists of one's own items carry no role, so they mean owner
export const getItemRole = (item) => item?.role || "owner";

// What the interface may offer for an item; the server checks every action again
export const getItemPermissions = (item) => {
  const role = getItemRole(item);

  const isOwner = role === "owner";
  const canEdit = EDIT_ROLES.includes(role);

  return {
    role,
    isOwner,
    canEdit,
    // The owner, or whoever added the item to someone else's folder while they can still edit there
    canTrash: isOwner || (canEdit && item?.addedBy?.isYou === true),
  };
};

// "Added by Sima" or "Added by you" when someone other than the owner put the item there, otherwise null
export const getAddedByLabel = (item) => {
  const addedBy = item?.addedBy;
  if (!addedBy || typeof addedBy !== "object") return null;

  return addedBy.isYou ? "Added by you" : `Added by ${addedBy.name || "someone"}`;
};

// True when a role may rename and edit content
export const canEditWithRole = (role) => EDIT_ROLES.includes(role);

export const getRoleLabel = (role) => ROLE_LABELS[role] || ROLE_LABELS.view;