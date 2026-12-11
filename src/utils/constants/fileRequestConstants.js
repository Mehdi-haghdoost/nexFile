// Status filters, matching the values the request route expects
export const FILE_REQUEST_FILTERS = [
    { label: 'All', value: 'All' },
    { label: 'Opened', value: 'Opened' },
    { label: 'Closed', value: 'Closed' },
];

export const FILE_REQUEST_COLUMNS = [
    { id: 'name', label: 'Name', sortable: true, width: 'flex-1' },
    { id: 'created', label: 'Created', sortable: true, width: 'w-[120px] lg:w-[150px]' },
    { id: 'expiration', label: 'Expiration', sortable: true, width: 'w-[120px] lg:w-[150px]' },
    { id: 'submitters', label: 'Submitters', sortable: true, width: 'w-[100px] lg:w-[120px]' },
    { id: 'uploads', label: 'Uploads', sortable: true, width: 'w-[100px] lg:w-[120px]' },
    { id: 'action', label: 'Action', sortable: false, width: 'w-[52px]' },
];

// Field limits, the same on the form and on the server
export const FILE_REQUEST_LIMITS = {
    TITLE_MAX: 255,
    DESCRIPTION_MAX: 1000,
    PASSWORD_MIN: 6,
    PASSWORD_MAX: 128,
    SUBMITTER_NAME_MAX: 100,
    FILE_NAME_MAX: 255,
    MAX_FILE_BYTES: 100 * 1024 * 1024,
};

// What a request's status means once its deadline is taken into account
export const FILE_REQUEST_STATES = {
    OPEN: 'open',
    CLOSED: 'closed',
    EXPIRED: 'expired',
};