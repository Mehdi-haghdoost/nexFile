// Public link pages live outside the private sections, like transfers under /t
export const PUBLIC_LINK_PATH = '/s';

// Every public link route sits under this prefix, which the middleware already leaves open
export const PUBLIC_LINK_API_PATH = '/api/public/links';

// Who can open a link: anyone, people the item is shared with, or the owner's organization
export const LINK_ACCESS_LEVELS = ['anyone', 'invited', 'team'];

// Random bytes behind a link token, giving a 32-character address that cannot be guessed
export const LINK_TOKEN_BYTES = 24;

// Link passwords are one-off secrets, so the bar is lower than for account passwords
export const LINK_PASSWORD_MIN_LENGTH = 4;
export const LINK_PASSWORD_MAX_LENGTH = 128;

// Lifetime given to a link when the organization requires expiry and no date was chosen
export const LINK_DEFAULT_EXPIRY_DAYS = 30;

// Cookie proving a visitor entered the correct link password
export const LINK_ACCESS_COOKIE = 'linkAccess';

// How long an unlocked link stays unlocked, in seconds
export const LINK_ACCESS_TTL_SECONDS = 60 * 60;

// Most folders and most files one folder listing returns
export const LINK_FOLDER_LIST_LIMIT = 500;

// Why a link cannot be opened, so the public page can explain each case
export const LINK_ERROR_CODES = {
    NOT_FOUND: 'NOT_FOUND',
    EXPIRED: 'EXPIRED',
    POLICY_BLOCKED: 'POLICY_BLOCKED',
    SIGN_IN_REQUIRED: 'SIGN_IN_REQUIRED',
    NO_ACCESS: 'NO_ACCESS',
    PASSWORD_REQUIRED: 'PASSWORD_REQUIRED',
    NOT_IN_LINK: 'NOT_IN_LINK',
    DOWNLOADS_DISABLED: 'DOWNLOADS_DISABLED',
    NOT_DOWNLOADABLE: 'NOT_DOWNLOADABLE',
    NO_PREVIEW: 'NO_PREVIEW',
};