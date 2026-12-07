import {buildErrorStruct, type ErrorStruct} from "../error-codes.js";

const name = `iCloudPhotosError`;
const prefix = `ICLOUD_PHOTOS`;

export const SETUP_FAILED: ErrorStruct = buildErrorStruct(
    name, prefix, `SETUP_FAILED`, `Unable to get iCloud Photos service ready`,
);

export const SETUP_ERROR: ErrorStruct = buildErrorStruct(
    name, prefix, `SETUP_ERROR`, `Unexpected error while setting up iCloud Photos`,
);

export const INDEXING_STATE_UNAVAILABLE: ErrorStruct = buildErrorStruct(
    name, prefix, `INDEXING_STATE_UNAVAILABLE`, `Unable to get indexing state`,
);

export const INDEXING_IN_PROGRESS: ErrorStruct = buildErrorStruct(
    name, prefix, `INDEXING_IN_PROGRESS`, `iCloud reports indexing in progress, continuing sync without deleting local assets`,
);

export const INDEXING_FAILED_UNUSED_INDEX: ErrorStruct = buildErrorStruct(
    name, prefix, `INDEXING_FAILED_UNUSED_INDEX`, `iCloud reports a failed indexing job for an index this application does not use, continuing sync without deleting local assets`,
);

export const INDEXING_FAILED: ErrorStruct = buildErrorStruct(
    name, prefix, `INDEXING_FAILED`, `iCloud reports a failed indexing job for an index this application relies on`,
);

export const INDEXING_STATE_UNKNOWN: ErrorStruct = buildErrorStruct(
    name, prefix, `INDEXING_STATE_UNKNOWN`, `Unknown indexing state`,
);

export const UNEXPECTED_QUERY_RESPONSE: ErrorStruct = buildErrorStruct(
    name, prefix, `UNEXPECTED_QUERY_RESPONSE`, `Received unexpected query response format`,
);

export const UNEXPECTED_LOOKUP_RESPONSE: ErrorStruct = buildErrorStruct(
    name, prefix, `UNEXPECTED_LOOKUP_RESPONSE`, `Received unexpected lookup response format`,
);

export const UNEXPECTED_OPERATIONS_RESPONSE: ErrorStruct = buildErrorStruct(
    name, prefix, `UNEXPECTED_OPERATIONS_RESPONSE`, `Received unexpected operations response format`,
);

export const FOLDER_STRUCTURE: ErrorStruct = buildErrorStruct(
    name, prefix, `FOLDER_STRUCTURE`, `Unable to fetch folder structure`,
);

export const DELETED_RECORD: ErrorStruct = buildErrorStruct(
    name, prefix, `DELETED_RECORD`, `Ignoring deleted record`,
);

export const HIDDEN_RECORD: ErrorStruct = buildErrorStruct(
    name, prefix, `HIDDEN_RECORD`, `Ignoring hidden record`,
);

export const DUPLICATE_RECORD: ErrorStruct = buildErrorStruct(
    name, prefix, `DUPLICATE_RECORD`, `Ignoring duplicate record`,
);

export const UNWANTED_RECORD_TYPE: ErrorStruct = buildErrorStruct(
    name, prefix, `UNWANTED_RECORD_TYPE`, `Ignoring unwanted record type`,
);

export const UNKNOWN_RECORD_TYPE: ErrorStruct = buildErrorStruct(
    name, prefix, `UNKNOWN_RECORD_TYPE`, `Ignoring unknown record type`,
);

export const UNKNOWN_ALBUM: ErrorStruct = buildErrorStruct(
    name, prefix, `UNKNOWN_ALBUM`, `Ignoring unknown album`,
);

export const UNWANTED_ALBUM: ErrorStruct = buildErrorStruct(
    name, prefix, `UNWANTED_ALBUM`, `Ignoring unwanted album`,
);

export const REQUEST_FAILED: ErrorStruct = buildErrorStruct(
    name, prefix, `REQUEST_FAILED`, `CloudKit request failed`,
);

export const COUNT_DATA: ErrorStruct = buildErrorStruct(
    name, prefix, `COUNT_DATA`, `Unable to extract count data`,
);

export const FETCH_RECORDS: ErrorStruct = buildErrorStruct(
    name, prefix, `FETCH_RECORDS`, `Unable to fetch records`,
);

export const REFRESH_DOWNLOAD_URL: ErrorStruct = buildErrorStruct(
    name, prefix, `REFRESH_DOWNLOAD_URL`, `Unable to refresh expired download URLs`,
);

export const MISSING_DOWNLOAD_URL: ErrorStruct = buildErrorStruct(
    name, prefix, `MISSING_DOWNLOAD_URL`, `Asset has no download URL`,
);
