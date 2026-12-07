import {jsonc} from 'jsonc';
import PQueue from 'p-queue';
import {ICLOUD_PHOTOS_ERR} from '../../../app/error/error-codes.js';
import {errorMessage, iCPSError} from '../../../app/error/error.js';
import {type AlbumAssets, AlbumType} from '../../photos-library/model/album.js';
import type {Asset} from '../../photos-library/model/asset.js';
import {iCPSEventPhotos, iCPSEventRuntimeWarning} from '../../resources/events-types.js';
import {type HttpRequestConfig, isHttpError} from '../../resources/http-client.js';
import {Resources} from '../../resources/main.js';
import {ENDPOINTS, type PhotosSetupResponseZone} from '../../resources/network-types.js';
import {SyncEngineHelper} from '../../sync-engine/helper.js';
import * as QueryBuilder from './query-builder.js';
import {CPLAlbum, CPLAsset, CPLMaster} from './query-parser.js';
import type {ZoneArea} from '../../resources/resource-types.js';
import {HIDDEN_ALBUM_NAME, HIDDEN_ALBUM_UUID} from '../../photos-library/constants.js';

/**
 * To perform an operation, a record change tag is required. Hardcoding it for now
 */
const RECORD_CHANGE_TAG = `21h2`;

/**
 * The record limit requested per query.
 * iCloud returns at most 200 records per request, but in order to divide by 3 (for albums) and 2 (for all pictures) 198 is more convenient.
 * Requests are only planned based on this limit - if iCloud returns fewer records, the missing records are requested again.
 */
const MAX_RECORDS_LIMIT = 198;

/**
 * A single page of query results
 */
export type QueryPage = {
    /**
     * The records returned by the backend
     */
    records: any[],
    /**
     * The marker to request the next page of the same query, if more results are available
     */
    continuationMarker?: string,
}

/**
 * The maximum length of a non-JSON response body included in an error message
 */
const MAX_ERROR_BODY_LENGTH = 200;

/**
 * CloudKit server error codes, asking the client to retry the request after the provided amount of time
 */
const RETRYABLE_SERVER_ERROR_CODES = [`THROTTLED`, `TRY_AGAIN_LATER`];

/**
 * The number of times a single request is retried, after CloudKit asked to retry it later
 */
const MAX_THROTTLED_RETRIES = 10;

/**
 * The time in seconds to wait before retrying a throttled request, if CloudKit did not provide a valid one
 */
const DEFAULT_RETRY_AFTER = 10;

/**
 * The maximum number of concurrent CloudKit requests, once CloudKit asked to retry a request later for the first time - halved whenever CloudKit asks to retry later again after the waiting period, down to 1
 */
const THROTTLED_CONCURRENCY = 8;

/**
 * The maximum number of records iCloud accepts in a single lookup
 */
const MAX_LOOKUP_RECORDS = 200;

/**
 * Download URLs expiring within this time (in ms) are refreshed before they are used
 */
const DOWNLOAD_URL_EXPIRY_MARGIN = 60 * 1000;

/**
 * This class holds connection and state with the iCloud Photos Backend and provides functions to access the data stored there
 */
export class iCloudPhotos {
    /**
     * A promise that will resolve, once the object is ready or reject, in case there is an error
     */
    ready: Promise<void>;

    /**
     * The point in time (in ms since epoch) until which CloudKit asked to pause requests
     */
    _throttledUntil: number = 0;

    /**
     * Queue limiting the number of concurrent CloudKit requests. Unlimited, until CloudKit asks to retry a request later - from then on limited for the lifetime of this object, so retried requests are not sent as one burst
     */
    _cloudKitQueue: PQueue = new PQueue({concurrency: Infinity});

    /**
     * Assets whose download has not started yet, in download order - their expired download URLs are refreshed together with the URL of the current download
     */
    pendingDownloads: Set<Asset> = new Set();

    /**
     * Running refreshes of download URLs, by asset
     */
    _downloadURLRefreshes: Map<Asset, Promise<void>> = new Map();

    /**
     * Whether iCloud reported a running indexing job for any zone during the last setup - in this case the remote state might be incomplete
     */
    indexingInProgress: boolean = false;

    /**
     * Creates a new iCloud Photos Class
     */
    constructor() {
        // checkingIndexingStatus() never rejects, it emits iCPSEventPhotos.ERROR instead
        Resources.events(this).on(iCPSEventPhotos.SETUP_COMPLETED, () => void this.checkingIndexingStatus());

        this.ready = this.getReady();
    }

    /**
     * Listeners of a previously created promise are removed, so that a stale (already settled) promise does not consume the events of a later setup
     * @returns - A promise, that will resolve once this objects emits 'READY' or reject if it emits 'ERROR'
     */
    getReady(): Promise<void> {
        Resources.events(this)
            .removeListeners(iCPSEventPhotos.READY)
            .removeListeners(iCPSEventPhotos.ERROR);

        return new Promise<void>((resolve, reject) => {
            Resources.events(this)
                .once(iCPSEventPhotos.READY, () => resolve())
                .once(iCPSEventPhotos.ERROR, err => reject(err));
        });
    }

    /**
     * Starting iCloud Photos service, acquiring all necessary account information required to interact with the backend. This includes information about a shared library
     * Will emit SETUP_COMPLETE or ERROR
     * @returns A promise, that will resolve once the service is available or reject in case of an error
     * @emits iCPSEventPhotos.SETUP_COMPLETED - Once the setup is completed
     * @emits iCPSEventPhotos.ERROR - In case of an error during setup - The iCPSError is provided as argument
     */
    async setup() {
        // The setup is repeated when re-establishing the connection (e.g. on sync retries), the result of a previous setup must not be re-used
        this.ready = this.getReady();
        try {
            Resources.logger(this).debug(`Getting iCloud Photos account information`);

            Resources.network().applyZones(
                await this.getZonesInArea(`PRIVATE`),
                await this.getZonesInArea(`SHARED`)
            )

            Resources.logger(this).debug(`Successfully gathered iCloud Photos account information`);
            Resources.emit(iCPSEventPhotos.SETUP_COMPLETED);
        } catch (err) {
            Resources.emit(iCPSEventPhotos.ERROR, new iCPSError(ICLOUD_PHOTOS_ERR.SETUP_ERROR).addCause(err));
        } 
        return this.ready;
    }

    /**
     * Checks for everyone zone available in the respective area
     * @param area Either private or shared - depending on the ownership of the area
     * @returns An array of zone references
     */
    private async getZonesInArea(area: ZoneArea): Promise<PhotosSetupResponseZone[]> {
        Resources.logger(this).debug(`Getting zones in ${area} area`);
        const validatedResponse = await Resources.network().post(ENDPOINTS.PHOTOS.AREAS[area] + ENDPOINTS.PHOTOS.PATH.ZONES, {}, Resources.validator().response.photosSetup);
        return validatedResponse.data.zones;
    }

    /**
     * Checking indexing state of all available zones of the photos service
     * A running indexing job does not block the sync, since iCloud reports stale jobs as running while all records are available - instead `indexingInProgress` is set, so that local deletions can be deferred
     * A failed indexing job is treated the same way, as long as the failed index is not used by this application
     * @emits iCPSEventPhotos.READY - If the indexing state could be read
     * @emits iCPSEventPhotos.ERROR - If the indexing state is unavailable or unknown - The iCPSError is provided as argument
     * Will emit READY, or ERROR
     */
    async checkingIndexingStatus() {
        Resources.logger(this).debug(`Checking Indexing Status of iCloud Photos Account`);
        this.indexingInProgress = false;
        try {
            await this.checkIndexingStatusForZone(QueryBuilder.Zones.Primary);
            if (Resources.manager().sharedZoneAvailable) {
                await this.checkIndexingStatusForZone(QueryBuilder.Zones.Shared);
            }

            Resources.emit(iCPSEventPhotos.READY);
        } catch (err) {
            Resources.emit(iCPSEventPhotos.ERROR, new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_STATE_UNAVAILABLE).addCause(err));
        }
    }

    /**
     * Checks the indexing status of a given zone.
     * @param zone - The zone to check
     * @returns If indexing is finished or still running
     * @throws An iCPSError, if the indexing state is unavailable or unknown, or if the indexing job failed for an index in use (or an index that cannot be determined)
     * @emits iCPSEventRuntimeWarning.INDEXING_IN_PROGRESS - If indexing is still running, or failed for an index that is not in use - provides the iCPSError (including zone and progress or failed index) as argument
     */
    async checkIndexingStatusForZone(zone: QueryBuilder.Zones) {
        const result = await this.performQuery(zone, `CheckIndexingState`);

        const indexingState = result[0]?.fields?.state?.value as string;

        if (!indexingState) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_STATE_UNAVAILABLE)
                .addMessage(`zone: ${zone}`)
                .addContext(`icloudResult`, result);
        }

        // iCloud reports stale indexing jobs as running (with progress 0), while all records are available (observed 2026-10) - therefore not blocking the sync
        if (indexingState === `RUNNING`) {
            const indexingInProgressWarning = new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_IN_PROGRESS)
                .addMessage(`zone: ${zone}`);

            const progress = result[0]?.fields?.progress?.value;
            if (progress !== undefined) {
                indexingInProgressWarning.addMessage(`progress ${progress}`);
            }

            this.indexingInProgress = true;
            Resources.emit(iCPSEventRuntimeWarning.INDEXING_IN_PROGRESS, indexingInProgressWarning);
            return;
        }

        if (indexingState === `FINISHED`) {
            Resources.logger(this).info(`Indexing of ${zone} finished, sync can start!`);
            return;
        }

        const indexingError = result[0]?.fields?.error?.value;

        // iCloud reports failed indexing jobs for indexes this application does not query (observed 2026-11) - therefore only blocking the sync if an index in use is affected
        if (indexingState === `FAILED`) {
            const failedIndex = iCloudPhotos.getFailedIndex(indexingError);
            if (failedIndex !== undefined && !QueryBuilder.INDEXES_IN_USE.includes(failedIndex)) {
                this.indexingInProgress = true;
                Resources.emit(iCPSEventRuntimeWarning.INDEXING_IN_PROGRESS, new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_FAILED_UNUSED_INDEX)
                    .addMessage(`zone: ${zone}`)
                    .addMessage(`index: ${failedIndex}`));
                return;
            }

            const indexingFailedError = new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_FAILED)
                .addContext(`icloudResult`, result)
                .addMessage(`zone: ${zone}`);
            if (indexingError !== undefined) {
                indexingFailedError.addMessage(`error: ${indexingError}`);
            }

            throw indexingFailedError;
        }

        throw new iCPSError(ICLOUD_PHOTOS_ERR.INDEXING_STATE_UNKNOWN)
            .addContext(`icloudResult`, result)
            .addMessage(`zone: ${zone}`)
            .addMessage(`indexing state: ${indexingState}`);
    }

    /**
     * Extracts the name of the affected index from the error of a failed indexing job, e.g. `CKCloudDBException:No index with requested name: <index>`
     * @param indexingError - The `error` field of the `CheckIndexingState` record
     * @returns The index name without an `:<id>` suffix, or undefined, if the error does not name an index
     */
    static getFailedIndex(indexingError: unknown): string | undefined {
        if (typeof indexingError !== `string`) {
            return undefined;
        }

        return indexingError.match(/No index with requested name: ([^\s:]+)/)?.[1];
    }

    /**
     * Performs a query against the iCloud Photos Service, following the continuation marker until all results are fetched
     * @param zone - Defines the zone to be used
     * @param recordType - The requested record type
     * @param filterBy - An array of filter instructions
     * @param resultsLimit - The number of records requested per page, iCloud returns at most 200 records per request
     * @param desiredKeys - The fields requested from the backend
     * @returns An array of records as returned by the backend
     * @throws An iCPSError, if the request was rejected (containing the CloudKit error details) or the response is invalid - an HttpError, if no response was received
     */
    async performQuery(zone: QueryBuilder.Zones, recordType: string, filterBy?: any[], resultsLimit?: number, desiredKeys?: string[]): Promise<any[]> {
        const records: any[] = [];
        let continuationMarker: string | undefined;
        do {
            const page = await this.performQueryPage(zone, recordType, filterBy, resultsLimit, desiredKeys, continuationMarker);
            records.push(...page.records);
            // An empty page or a repeated marker would never finish the query
            continuationMarker = page.records.length > 0 && page.continuationMarker !== continuationMarker
                ? page.continuationMarker
                : undefined;
        } while (continuationMarker);

        return records;
    }

    /**
     * Performs a single query request against the iCloud Photos Service
     * @param zone - Defines the zone to be used
     * @param recordType - The requested record type
     * @param filterBy - An array of filter instructions
     * @param resultsLimit - The number of records requested, iCloud returns at most 200 records per request
     * @param desiredKeys - The fields requested from the backend
     * @param continuationMarker - The marker returned by the previous page of the same query, in order to request the next page
     * @returns The records as returned by the backend, as well as the marker for the next page if more results are available
     * @throws An iCPSError, if the request was rejected (containing the CloudKit error details) or the response is invalid - an HttpError, if no response was received
     */
    async performQueryPage(zone: QueryBuilder.Zones, recordType: string, filterBy?: any[], resultsLimit?: number, desiredKeys?: string[], continuationMarker?: string): Promise<QueryPage> {
        const config: HttpRequestConfig = {
            params: {
                remapEnums: `True`,
            },
        };

        const zoneId = QueryBuilder.getZoneID(zone)

        const data: any = {
            query: {
                recordType: `${recordType}`,
            },
            zoneID: {
                zoneName: zoneId.zoneName,
                zoneType: zoneId.zoneType,
                ownerRecordName: zoneId.ownerRecordName,
            }
        };

        if (filterBy) {
            data.query.filterBy = filterBy;
        }

        if (desiredKeys) {
            data.desiredKeys = desiredKeys;
        }

        if (resultsLimit) {
            data.resultsLimit = resultsLimit;
        }

        if (continuationMarker) {
            data.continuationMarker = continuationMarker;
        }

        // Only the response format is schema validated, the records are parsed defensively
        const queryResponse = await this.sendRequest(
            () => Resources.network().post(ENDPOINTS.PHOTOS.AREAS[zoneId.area] + ENDPOINTS.PHOTOS.PATH.QUERY, data, Resources.validator().response.query, config),
            `${recordType} query`,
        );
        return {
            records: queryResponse.data.records,
            continuationMarker: queryResponse.data.continuationMarker,
        };
    }

    /**
     * Looks up records by their name
     * @param zone - Defines the zone to be used
     * @param recordNames - The (unique) names of the records, at most 200
     * @param desiredKeys - The fields to be returned
     * @returns An array of records - records that could not be found only contain a server error code
     * @throws An iCPSError, if the request was rejected (containing the CloudKit error details) or the response is invalid - an HttpError, if no response was received
     */
    async lookupRecords(zone: QueryBuilder.Zones, recordNames: string[], desiredKeys: string[]): Promise<any[]> {
        const config: HttpRequestConfig = {
            params: {
                remapEnums: `True`,
            },
        };

        const zoneId = QueryBuilder.getZoneID(zone);
        const data = {
            records: recordNames.map(recordName => ({recordName})),
            zoneID: {
                zoneName: zoneId.zoneName,
                zoneType: zoneId.zoneType,
                ownerRecordName: zoneId.ownerRecordName,
            },
            desiredKeys,
        };

        const lookupResponse = await this.sendRequest(
            () => Resources.network().post(ENDPOINTS.PHOTOS.AREAS[zoneId.area] + ENDPOINTS.PHOTOS.PATH.LOOKUP, data, Resources.validator().response.lookup, config),
            `record lookup`,
        );
        return lookupResponse.data.records;
    }

    /**
     * Performs a single operation with the iCloud Backend
     * @param zone - Defines the zone to be used
     * @param operationType - The type of operation, that should be performed
     * @param recordNames - The list of recordNames of the asset the operation should be performed on
     * @param fields - The fields to be altered
     * @returns An array of records that have been altered
     * @throws An iCPSError, if the request was rejected (containing the CloudKit error details) or the response is invalid - an HttpError, if no response was received
     */
    async performOperation(zone: QueryBuilder.Zones, operationType: string, fields: any, recordNames: string[]): Promise<any[]> {
        const config: HttpRequestConfig = {
            params: {
                remapEnums: `True`,
            },
        };

        const zoneId = QueryBuilder.getZoneID(zone)

        const data: any = {
            operations: [],
            zoneID: {
                zoneName: zoneId.zoneName,
                zoneType: zoneId.zoneType,
                ownerRecordName: zoneId.ownerRecordName,
            },
            atomic: true,
        };

        data.operations = recordNames.map(recordName => ({
            operationType: `${operationType}`,
            record: {
                recordName: `${recordName}`,
                recordType: `CPLAsset`,
                recordChangeTag: RECORD_CHANGE_TAG,
                fields,
            },
        }));

        // Only the response format is schema validated, the records are parsed defensively
        const operationResponse = await this.sendRequest(
            () => Resources.network().post(ENDPOINTS.PHOTOS.AREAS[zoneId.area] + ENDPOINTS.PHOTOS.PATH.MODIFY, data, Resources.validator().response.operation, config),
            `${operationType} operation`,
        );
        return operationResponse.data.records;
    }

    /**
     * Sends a request to the iCloud Photos Service, retrying it in case CloudKit asks to retry later (e.g. because the client is throttled).
     * Throttling applies to all requests: While waiting, all other requests sent through this function are paused as well, and the number of concurrent requests is lowered (see `throttle`).
     * @param request - A function sending the request
     * @param description - A description of the request, used in log and error messages
     * @returns The response of the request
     * @throws An iCPSError, if the request was rejected (containing the CloudKit error details) or the response is invalid - an HttpError, if no response was received
     */
    async sendRequest<T>(request: () => Promise<T>, description: string): Promise<T> {
        for (let retry = 0; ; retry++) {
            await this.awaitThrottling();
            try {
                return await this._cloudKitQueue.add(async () => {
                    // Requests that were queued while CloudKit asked to retry later must not be sent before the waiting time passed
                    await this.awaitThrottling();
                    return request();
                });
            } catch (err) {
                const retryAfter = this.getRetryAfter(err);
                if (retryAfter === undefined || retry >= MAX_THROTTLED_RETRIES) {
                    throw this.wrapRequestError(err, description);
                }

                Resources.logger(this).warn(`CloudKit asked to retry ${description} after ${retryAfter}s (retry ${retry + 1}/${MAX_THROTTLED_RETRIES})`);
                this.throttle(retryAfter);
            }
        }
    }

    /**
     * Pauses all CloudKit requests for the given time and, once per waiting period, lowers the number of concurrent CloudKit requests
     * The metadata rate limiter is paused as well, so requests that are already queued there are not sent while waiting
     * @param retryAfter - The time in seconds CloudKit asked to wait
     */
    throttle(retryAfter: number) {
        // Requests that were already sent when the waiting period started are answered within the same period - only a request rejected after the period lowers the concurrency again
        const newThrottlingPeriod = Date.now() >= this._throttledUntil;
        this._throttledUntil = Math.max(this._throttledUntil, Date.now() + (retryAfter * 1000));
        Resources.network().pauseRateLimiter(retryAfter * 1000);

        if (!newThrottlingPeriod) {
            return;
        }

        const concurrency = this._cloudKitQueue.concurrency === Infinity
            ? THROTTLED_CONCURRENCY
            : Math.max(1, Math.floor(this._cloudKitQueue.concurrency / 2));
        if (concurrency !== this._cloudKitQueue.concurrency) {
            Resources.logger(this).info(`Limiting concurrent CloudKit requests to ${concurrency}`);
            this._cloudKitQueue.concurrency = concurrency;
        }
    }

    /**
     * Waits until the throttling period requested by CloudKit has passed
     * @returns A promise that resolves, once requests can be sent again
     */
    async awaitThrottling() {
        const delay = this._throttledUntil - Date.now();
        if (delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    /**
     * Determines if CloudKit asked to retry a failed request later and how long to wait
     * Any error response providing a wait time (`retryAfter` in the body or the `Retry-After` header) is retried after exactly that time, e.g. 503s with a wait time of more than 20 minutes.
     * Throttled requests (429, or THROTTLED/TRY_AGAIN_LATER) without a valid wait time are retried after a default time.
     * @param err - The error thrown by the request
     * @returns The time in seconds to wait before retrying the request, or undefined if the request should not be retried
     */
    getRetryAfter(err: unknown): number | undefined {
        if (!isHttpError(err) || err.response === undefined) {
            return undefined;
        }

        const {status, headers, data} = err.response;
        const body = typeof data === `object` && data !== null ? data : {};
        const rawRetryAfter = body.retryAfter ?? headers[`retry-after`];
        const retryAfter = typeof rawRetryAfter === `number` || (typeof rawRetryAfter === `string` && rawRetryAfter.trim().length > 0)
            ? Number(rawRetryAfter)
            : NaN;
        if (Number.isFinite(retryAfter) && retryAfter >= 0) {
            return retryAfter;
        }

        return status === 429 || RETRYABLE_SERVER_ERROR_CODES.includes(body.serverErrorCode)
            ? DEFAULT_RETRY_AFTER
            : undefined;
    }

    /**
     * Attaches the error details provided by CloudKit to a failed request, since the HTTP status alone does not explain the failure
     * @param err - The error thrown by the request
     * @param request - A description of the failed request
     * @returns An iCPSError containing the CloudKit error details, if the request received a response - the provided error otherwise
     */
    wrapRequestError(err: unknown, request: string): unknown {
        if (!isHttpError(err) || err.response === undefined) {
            return err;
        }

        const {status, headers, data, text} = err.response;
        const wrappedError = new iCPSError(ICLOUD_PHOTOS_ERR.REQUEST_FAILED)
            .addMessage(request)
            .addMessage(`status ${status}`)
            .addCause(err);

        if (typeof data === `object` && data !== null) {
            if (data.serverErrorCode !== undefined || data.reason !== undefined) {
                wrappedError.addMessage(`${data.serverErrorCode ?? `unknown error`}: ${data.reason ?? `no reason provided`}`);
            }

            if (data.retryAfter !== undefined) {
                wrappedError.addMessage(`retry after ${data.retryAfter}s`);
            }
        } else if (text.trim().length > 0) {
            wrappedError.addMessage(`response: ${text.replace(/\s+/g, ` `).trim().slice(0, MAX_ERROR_BODY_LENGTH)}`);
        }

        if (headers[`retry-after`] !== undefined) {
            wrappedError.addMessage(`retry-after header ${headers[`retry-after`]}`);
        }

        return wrappedError.addContext(`responseBody`, text.slice(0, 10 * MAX_ERROR_BODY_LENGTH));
    }

    /**
     * Fetches all album records, traversing the directory tree
     * @remarks Since the shared library currently does not support it's own directory tree / WebUI does not show pictures in folders we only do this for the primary zone
     *          Since we are requesting them based on parent folder and are starting from the root folder the results array should yield: If folder A is closer to the root than folder B, the index of A is smaller than the index of B
     * @returns An array of all album records in the account
     * @throws An iCPSError if fetching fails
     */
    async fetchAllCPLAlbums(): Promise<CPLAlbum[]> {
        try {
            // Final list of all albums
            const albumRecords: CPLAlbum[] = [];

            // Folders of the current level of the directory tree, starting with the root folder
            let currentLevel: (string | undefined)[] = [undefined];

            while (currentLevel.length > 0) {
                // Fetching a whole level at once and waiting for all requests to settle - this way no request is left running unobserved, in case one of them fails
                const levelAlbums = (await SyncEngineHelper.settleAll(currentLevel.map(folderId => this.fetchCPLAlbums(folderId)))).flat();

                currentLevel = [];
                for (const nextAlbum of levelAlbums) {
                    // If album is a folder, there is stuff in there, adding it to the next level
                    if (nextAlbum.albumType === AlbumType.FOLDER) {
                        Resources.logger(this).debug(`Adding child elements of ${nextAlbum.albumNameEnc} to the processing queue`);
                        currentLevel.push(nextAlbum.recordName);
                    }

                    // Adding completed album
                    albumRecords.push(nextAlbum);
                }
            }

            // The 'Hidden' album is not part of the album tree, adding it as top level album
            if (Resources.manager().syncHidden) {
                albumRecords.push(await this.fetchHiddenCPLAlbum());
            }

            return albumRecords;
        } catch (err) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.FOLDER_STRUCTURE).addCause(err);
        }
    }

    /**
     * Builds the request to receive all albums and folders for the given folder from the iCloud backend
     * @remarks Since the shared library currently does not support it's own directory tree / WebUI does not show pictures in folders we only do this for the primary zone
     * @param folderId- The record name of the folder. If parent is undefined, all albums without parent will be returned.
     * @returns A promise, that once resolved, contains all subfolders for the provided folder
     */
    buildAlbumRecordsRequest(folderId?: string): Promise<any[]> {
        return folderId === undefined
            ? this.performQuery(QueryBuilder.Zones.Primary, QueryBuilder.RECORD_TYPES.ALBUM_RECORDS)
            : this.performQuery(
                QueryBuilder.Zones.Primary,
                QueryBuilder.RECORD_TYPES.ALBUM_RECORDS,
                [QueryBuilder.getParentFilterForParentId(folderId)],
            );
    }

    /**
     * Filters unwanted picture records before post-processing
     * @param record - The record to be filtered
     * @throws An iCPSError, in case the provided record should be ignored
     */
    filterAlbumRecord(record: any) {
        if (record.deleted === true) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.DELETED_RECORD)
                .addMessage(record.recordName)
                .addContext(`record`, record);
        }

        if (record.recordName === `----Project-Root-Folder----` || record.recordName === `----Root-Folder----`) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.UNWANTED_ALBUM)
                .addMessage(record.recordName)
                .addContext(`record`, record);
        }

        if (record.fields.albumType.value !== AlbumType.FOLDER
            && record.fields.albumType.value !== AlbumType.ALBUM) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.UNKNOWN_ALBUM)
                .addMessage(record.fields.albumType.value)
                .addContext(`record.fields`, record.fields);
        }
    }

    /**
     * Fetching a list of albums identified by their parent.
     * @remarks Since the shared library currently does not support it's own directory tree / WebUI does not show pictures in folders we only do this for the primary zone
     * @param parentId - The record name of the parent folder. If parent is undefined, all albums without parent will be returned.
     * @returns An array of folder and album records. Unwanted folders and folder types are filtered out. Albums have their items included (as a promise)
     */
    async fetchCPLAlbums(parentId?: string): Promise<CPLAlbum[]> {
        const cplAlbums: CPLAlbum[] = [];

        for (const album of await this.buildAlbumRecordsRequest(parentId)) {
            try {
                this.filterAlbumRecord(album);

                if (album.fields.albumType.value === AlbumType.ALBUM) {
                    const [albumCPLAssets, albumCPLMasters] = await this.fetchAllCPLAssetsMasters(album.recordName);
                    cplAlbums.push(CPLAlbum.parseFromQuery(album, this.getAlbumAssets(albumCPLAssets, albumCPLMasters)));
                }

                if (album.fields.albumType.value === AlbumType.FOLDER) {
                    cplAlbums.push(CPLAlbum.parseFromQuery(album));
                }
            } catch (err) {
                Resources.logger(this).info(`Error processing CPLAlbum: ${jsonc.stringify(album)}: ${errorMessage(err)}`);
            }
        }

        return cplAlbums;
    }

    /**
     * Builds the album holding all hidden assets. Since this album has no representation in the iCloud backend, it is assembled from the hidden assets
     * @returns The album record of the 'Hidden' album, containing all hidden assets
     * @throws An iCPSError, in case the hidden records could not be fetched
     */
    async fetchHiddenCPLAlbum(): Promise<CPLAlbum> {
        const [hiddenCPLAssets, hiddenCPLMasters] = await this.fetchHiddenCPLAssetsMasters();
        const hiddenAlbum = new CPLAlbum();
        hiddenAlbum.recordName = HIDDEN_ALBUM_UUID;
        hiddenAlbum.albumType = AlbumType.ALBUM;
        hiddenAlbum.albumNameEnc = Buffer.from(HIDDEN_ALBUM_NAME, `utf8`).toString(`base64`);
        hiddenAlbum.modified = 0;
        hiddenAlbum.assets = this.getAlbumAssets(hiddenCPLAssets, hiddenCPLMasters);
        return hiddenAlbum;
    }

    /**
     * Maps the provided records to the assets of an album
     * @param cplAssets - The CPLAsset records of the album
     * @param cplMasters - The CPLMaster records of the album
     * @returns The assets of the album, mapping the filename in the asset folder to the filename presented to the user
     */
    getAlbumAssets(cplAssets: CPLAsset[], cplMasters: CPLMaster[]): AlbumAssets {
        const albumAssets: AlbumAssets = {};
        SyncEngineHelper.convertCPLAssets(cplAssets, cplMasters).forEach(asset => {
            albumAssets[asset.getAssetFilename()] = asset.getPrettyFilename();
        });
        return albumAssets;
    }

    /**
     * Returns the number of records currently present in a given album.
     * This is necessary to properly handling splitting up the record requests (keeping iCloud API limitations in mind)
     * @param zone - Defines the zone to be used
     * @param albumId - The record name of the album, if undefined all pictures will be returned
     * @param hidden - If set and albumId is undefined, the hidden pictures will be counted instead of all pictures
     * @returns The number of assets within the given album
     * @throws An iCPSError in case the count cannot be obtained
     */
    async getPictureRecordsCountForZone(zone: QueryBuilder.Zones, albumId?: string, hidden: boolean = false): Promise<number> {
        try {
            const indexCountFilter = QueryBuilder.getIndexCountFilter(albumId, hidden);
            const countData = await this.performQuery(
                zone,
                QueryBuilder.RECORD_TYPES.INDEX_COUNT,
                [indexCountFilter],
            );
            return Number.parseInt(countData[0].fields.itemCount.value, 10);
        } catch (err) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.COUNT_DATA)
                .addMessage(`zone ${zone}`)
                .addCause(err);
        }
    }

    /**
     * The iCloud API is limiting the amount of records that can be obtained with a single request.
     * This function will split the album into ranges of positions, based on the expected size of the album, in order to fetch them in parallel.
     * @param zone - Defines the zone to be used
     * @param expectedNumberOfRecords - The amount of records expected within the given album
     * @param albumId - The record name of the album, if undefined all pictures will be returned
     * @param hidden - If set and albumId is undefined, the hidden pictures will be requested instead of all pictures
     * @returns An array of Promises, that will resolve to arrays of picture records
     */
    buildPictureRecordsRequestsForZone(zone: QueryBuilder.Zones, expectedNumberOfRecords: number, albumId?: string, hidden: boolean = false): Promise<any[]>[] {
        // On all pictures two records per photo are returned (CPLMaster & CPLAsset), on albums three (CPLMaster, CPLAsset & CPLContainerRelation) - all of them are counted against the limit
        const positionsPerRequest = albumId === undefined
            ? Math.floor(MAX_RECORDS_LIMIT / 2)
            : Math.floor(MAX_RECORDS_LIMIT / 3);
        const numberOfRequests = Math.ceil(expectedNumberOfRecords / positionsPerRequest);

        Resources.logger(this).debug(`Expecting ${expectedNumberOfRecords} records for album ${albumId === undefined ? `All photos` : albumId} in ${zone} library, executing ${numberOfRequests} queries`);

        // Collecting all promise queries for parallel execution
        const pictureRecordsRequests: Promise<any[]>[] = [];
        for (let index = 0; index < numberOfRequests; index++) {
            const startRank = index * positionsPerRequest;
            const endRank = Math.min(startRank + positionsPerRequest, expectedNumberOfRecords);
            pictureRecordsRequests.push(this.fetchPictureRecordsRange(zone, startRank, endRank, albumId, hidden));
        }

        return pictureRecordsRequests;
    }

    /**
     * Fetches the picture records within a range of positions of an album.
     * If iCloud returns fewer records than requested (e.g. because it lowered its record limit), the remaining positions are requested again:
     * Following the continuation marker if one was provided, otherwise starting the query at the first position that was not yet received.
     * @param zone - Defines the zone to be used
     * @param startRank - The first position of the range
     * @param endRank - The position after the last position of the range
     * @param albumId - The record name of the album, if undefined all pictures will be returned
     * @param hidden - If set and albumId is undefined, the hidden pictures will be requested instead of all pictures
     * @returns The picture records within the range, as returned by the backend - might include records of re-requested positions or positions beyond the range
     * @throws An iCPSError, if a query fails
     */
    async fetchPictureRecordsRange(zone: QueryBuilder.Zones, startRank: number, endRank: number, albumId?: string, hidden: boolean = false): Promise<any[]> {
        const records: any[] = [];

        // The continuation marker is only valid for the query it was returned by, therefore the start rank of that query is retained while following it
        let queryRank = startRank;
        let receivedRank = startRank;
        let continuationMarker: string | undefined;
        while (receivedRank < endRank) {
            Resources.logger(this).debug(`Building query for records of album ${albumId === undefined ? `All photos` : albumId} in ${zone} library at index ${receivedRank}${continuationMarker ? ` (continuing query at index ${queryRank})` : ``}`);
            const filters = [QueryBuilder.getStartRankFilterForStartRank(queryRank), QueryBuilder.getDirectionFilterForDirection()];
            if (albumId !== undefined) {
                filters.push(QueryBuilder.getParentFilterForParentId(albumId));
            }

            const page = await this.performQueryPage(
                zone,
                albumId !== undefined
                    ? QueryBuilder.RECORD_TYPES.PHOTO_RECORDS
                    : (hidden ? QueryBuilder.RECORD_TYPES.HIDDEN_PHOTOS : QueryBuilder.RECORD_TYPES.ALL_PHOTOS),
                filters,
                MAX_RECORDS_LIMIT,
                QueryBuilder.QUERY_KEYS,
                continuationMarker,
            );

            const receivedPositions = this.countReceivedPositions(page.records);
            if (receivedPositions === 0) {
                // No more records available, the count mismatch will be reported once all records are processed
                break;
            }

            records.push(...page.records);
            receivedRank += receivedPositions;
            if (page.continuationMarker && page.continuationMarker !== continuationMarker) {
                continuationMarker = page.continuationMarker;
            } else {
                continuationMarker = undefined;
                queryRank = receivedRank;
            }
        }

        return records;
    }

    /**
     * Counts the positions (photos) a page of picture records covers - every position has exactly one CPLAsset.
     * @remarks The number of CPLMasters is not reliable, since iCloud does not return a master for every asset
     * @param records - The records of the page, as returned by the backend
     * @returns The number of positions covered by the page
     */
    countReceivedPositions(records: any[]): number {
        return records.filter(record => record?.recordType === QueryBuilder.RECORD_TYPES.PHOTO_ASSET_RECORD).length;
    }

    /**
     * Filters unwanted picture records before post-processing
     * @param record - The record to be filtered
     * @param seen - An array of previously seen recordNames
     * @throws An iCPSError, in case the provided record should be ignored
     */
    filterPictureRecord(record: any, seen: Set<string>) {
        if (record?.deleted === true) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.DELETED_RECORD)
                .addContext(`record`, record);
        }

        if (!Resources.manager().syncHidden && record.fields?.isHidden?.value === 1) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.HIDDEN_RECORD)
                .addContext(`record`, record);
        }

        // If (Object.prototype.hasOwnProperty.call(seen, record.recordName)) {
        if (seen.has(record.recordName)) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.DUPLICATE_RECORD)
                .addContext(`record`, record);
        }

        if (record.recordType === QueryBuilder.RECORD_TYPES.CONTAINER_RELATION) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.UNWANTED_RECORD_TYPE)
                .addMessage(record.recordType)
                .addContext(`recordType`, record.recordType);
        }

        if (record.recordType !== QueryBuilder.RECORD_TYPES.PHOTO_MASTER_RECORD
            && record.recordType !== QueryBuilder.RECORD_TYPES.PHOTO_ASSET_RECORD) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.UNKNOWN_RECORD_TYPE)
                .addMessage(record.recordType)
                .addContext(`recordType`, record.recordType);
        }
    }

    /**
     * Fetching all pictures associated to an album within the given zone, identified by parentId
     * @param zone - Defines the zone to be used
     * @param parentId - The record name of the album, if undefined all pictures will be returned
     * @param hidden - If set and parentId is undefined, the hidden pictures will be returned instead of all pictures
     * @returns A tuple containing the plain records as returned by the backend and the expected number of assets within the album
     */
    async fetchAllPictureRecordsForZone(zone: QueryBuilder.Zones, parentId?: string, hidden: boolean = false): Promise<[any[], number]> {
        // Getting number of items in folder
        const expectedNumberOfRecords = await this.getPictureRecordsCountForZone(zone, parentId, hidden);

        // Creating requests, based on number of expected items
        const pictureRecordsRequests = this.buildPictureRecordsRequestsForZone(zone, expectedNumberOfRecords, parentId, hidden);

        // Merging arrays of arrays and waiting for all promises to settle - also if one of them fails, so no request is left running unobserved
        const allRecords: any[] = [];
        // Ranges might overlap, in case positions were re-requested
        const seen = new Set<string>();

        (await SyncEngineHelper.settleAll(pictureRecordsRequests)).forEach(records => {
            for (const record of records) {
                const recordKey = `${record?.recordType}/${record?.recordName}`;
                if (typeof record?.recordName === `string` && seen.has(recordKey)) {
                    continue;
                }

                seen.add(recordKey);
                allRecords.push(record);
            }
        });

        return [allRecords, expectedNumberOfRecords];
    }

    /**
     * Fetching all pictures associated to an album, identified by parentId
     * @param parentId - The record name of the album, if undefined all pictures will be returned (including hidden pictures, if enabled)
     * @returns An array of CPLMaster and CPLAsset records
     * @throws An iCPSError, in case the records could not be fetched
     * @emits iCPSEventRuntimeWarning.COUNT_MISMATCH - In case the number of fetched records does not match the expected number of records -  provides the album id, number of expected assets, actual CPL Assets and actual CPL Masters
     */
    async fetchAllCPLAssetsMasters(parentId?: string): Promise<[CPLAsset[], CPLMaster[]]> {
        Resources.logger(this).debug(`Fetching all picture records for album ${parentId === undefined ? `All photos` : parentId}`);

        let allRecords: any[];
        let expectedNumberOfRecords: number;
        try {
            [allRecords, expectedNumberOfRecords] = await this.fetchAllPictureRecordsForZone(QueryBuilder.Zones.Primary, parentId);

            // Merging assets of shared library, if available
            if (Resources.manager().sharedZoneAvailable && typeof parentId === `undefined`) { // Only fetch shared album records if no parentId is specified, since icloud api does not yet support shared records in albums
                Resources.logger(this).debug(`Fetching all picture records for album All photos for shared zone`);
                const [sharedRecords, sharedExpectedCount] = await this.fetchAllPictureRecordsForZone(QueryBuilder.Zones.Shared);
                allRecords = [...allRecords, ...sharedRecords];
                expectedNumberOfRecords += sharedExpectedCount;
            }

            // Merging hidden assets, if enabled, since they are not part of the 'All photos' query
            if (Resources.manager().syncHidden && typeof parentId === `undefined`) {
                const [hiddenRecords, hiddenExpectedCount] = await this.fetchAllHiddenPictureRecords();
                allRecords = [...allRecords, ...hiddenRecords];
                expectedNumberOfRecords += hiddenExpectedCount;
            }
        } catch (err) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.FETCH_RECORDS)
                .addMessage(`album ${parentId === undefined ? `'All photos'` : parentId}`)
                .addCause(err);
        }

        return this.parsePictureRecords(allRecords, expectedNumberOfRecords, parentId === undefined ? `All photos` : parentId);
    }

    /**
     * Fetching all hidden pictures
     * @returns An array of CPLMaster and CPLAsset records of all hidden pictures
     * @throws An iCPSError, in case the records could not be fetched
     * @emits iCPSEventRuntimeWarning.COUNT_MISMATCH - In case the number of fetched records does not match the expected number of records -  provides the album id, number of expected assets, actual CPL Assets and actual CPL Masters
     */
    async fetchHiddenCPLAssetsMasters(): Promise<[CPLAsset[], CPLMaster[]]> {
        Resources.logger(this).debug(`Fetching all hidden picture records`);
        try {
            const [hiddenRecords, hiddenExpectedCount] = await this.fetchAllHiddenPictureRecords();
            return this.parsePictureRecords(hiddenRecords, hiddenExpectedCount, HIDDEN_ALBUM_NAME);
        } catch (err) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.FETCH_RECORDS)
                .addMessage(`album '${HIDDEN_ALBUM_NAME}'`)
                .addCause(err);
        }
    }

    /**
     * Fetching the plain records of all hidden pictures of the primary and (if available) shared zone
     * @returns A tuple containing the plain records as returned by the backend and the expected number of hidden assets
     */
    async fetchAllHiddenPictureRecords(): Promise<[any[], number]> {
        let [hiddenRecords, expectedNumberOfRecords] = await this.fetchAllPictureRecordsForZone(QueryBuilder.Zones.Primary, undefined, true);

        if (Resources.manager().sharedZoneAvailable) {
            Resources.logger(this).debug(`Fetching all hidden picture records for shared zone`);
            const [sharedHiddenRecords, sharedExpectedCount] = await this.fetchAllPictureRecordsForZone(QueryBuilder.Zones.Shared, undefined, true);
            hiddenRecords = [...hiddenRecords, ...sharedHiddenRecords];
            expectedNumberOfRecords += sharedExpectedCount;
        }

        return [hiddenRecords, expectedNumberOfRecords];
    }

    /**
     * Filters and parses the plain records returned by the backend
     * @param allRecords - The plain records as returned by the backend
     * @param expectedNumberOfRecords - The number of assets expected within the records
     * @param albumName - The name of the album (used for logging)
     * @returns An array of CPLMaster and CPLAsset records
     * @emits iCPSEventRuntimeWarning.COUNT_MISMATCH - In case the number of fetched records does not match the expected number of records -  provides the album id, number of expected assets, actual CPL Assets and actual CPL Masters
     */
    parsePictureRecords(allRecords: any[], expectedNumberOfRecords: number, albumName: string): [CPLAsset[], CPLMaster[]] {
        let cplMasters: CPLMaster[] = [];
        const cplAssets: CPLAsset[] = [];

        // Post-processing response
        const seen = new Set<string>();
        const ignoredAssets: iCPSError[] = [];
        const hiddenAssets = new Set<string>();
        const hiddenMasters = new Set<string>();
        for (const record of allRecords) {
            try {
                this.filterPictureRecord(record, seen);

                if (record.recordType === QueryBuilder.RECORD_TYPES.PHOTO_MASTER_RECORD) {
                    cplMasters.push(CPLMaster.parseFromQuery(record));
                    seen.add(record.recordName);
                }

                if (record.recordType === QueryBuilder.RECORD_TYPES.PHOTO_ASSET_RECORD) {
                    cplAssets.push(CPLAsset.parseFromQuery(record));
                    seen.add(record.recordName);
                }
            } catch (err) {
                if ((err as iCPSError).code === ICLOUD_PHOTOS_ERR.HIDDEN_RECORD.code) {
                    hiddenAssets.add(record.recordName);
                    if (record.fields?.masterRef?.value?.recordName) {
                        hiddenMasters.add(record.fields.masterRef.value.recordName);
                    }
                }

                // Summarizing errors/warnings
                ignoredAssets.push((err as iCPSError));
            }
        }

        // Ignored hidden assets are still part of an album's count and their masters are returned as well - removing both (unless the master is still referenced)
        if (hiddenAssets.size > 0) {
            const referencedMasters = new Set(cplAssets.map(asset => asset.masterRef));
            cplMasters = cplMasters.filter(master => !hiddenMasters.has(master.recordName) || referencedMasters.has(master.recordName));
            expectedNumberOfRecords -= hiddenAssets.size;
        }

        // Pretty printing ignored assets
        if (ignoredAssets.length > 0) {
            Resources.logger(this).info(`Ignoring ${ignoredAssets.length} assets for ${albumName}:`);
            const erroredAssets = ignoredAssets.filter(err => err.code !== ICLOUD_PHOTOS_ERR.UNWANTED_RECORD_TYPE.code && err.code !== ICLOUD_PHOTOS_ERR.HIDDEN_RECORD.code); // Filtering 'expected' errors
            if (erroredAssets.length > 0) {
                Resources.logger(this).warn(`${erroredAssets.length} unexpected errors for ${albumName}: ${erroredAssets.map(err => err.code).join(`, `)}`);
            }
        }

        // There should be one CPLMaster and one CPLAsset per record, however the iCloud response is sometimes not adhering to this.
        if (cplMasters.length !== expectedNumberOfRecords || cplAssets.length !== expectedNumberOfRecords) {
            Resources.emit(iCPSEventRuntimeWarning.COUNT_MISMATCH,
                albumName,
                expectedNumberOfRecords,
                cplAssets.length,
                cplMasters.length,
            );
        } else {
            Resources.logger(this).debug(`Received expected amount (${expectedNumberOfRecords}) of records for album ${albumName}`);
        }

        return [cplAssets, cplMasters];
    }

    /**
     * Downloads an asset to the correct file location and applies relevant metadata to the file
     * An expired download URL is refreshed right before the download starts
     * @param asset - The asset to be downloaded
     * @returns A promise, that resolves, once the asset has been written to disk
     * @throws An error, in case the asset could not be downloaded
     */
    async downloadAsset(asset: Asset): Promise<void> {
        if (!asset.downloadURL) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.MISSING_DOWNLOAD_URL)
                .addContext(`asset`, asset);
        }

        await Resources.network().downloadData(() => this.getDownloadURL(asset), asset.getAssetFilePath(), asset.modified);
    }

    /**
     * Provides the download URL of an asset, after refreshing it if it expired
     * @param asset - The asset that is about to be downloaded
     * @returns The download URL - if the file changed remotely or no longer exists, this is still the expired URL
     * @throws An iCPSError, in case the URL could not be refreshed
     */
    async getDownloadURL(asset: Asset): Promise<string> {
        this.pendingDownloads.delete(asset);
        if (this.isDownloadURLExpired(asset) && asset.resourceRecordName !== undefined) {
            await (this._downloadURLRefreshes.get(asset) ?? this.refreshDownloadURLs(asset));
        }

        return asset.downloadURL!;
    }

    /**
     * Checks if the download URL of an asset expired, or is about to expire
     * @param asset - The asset to check
     * @returns True, if the URL's expiry time (query parameter `e`, in seconds since epoch) is reached within the margin - false, if it is not reached or unknown
     */
    isDownloadURLExpired(asset: Asset): boolean {
        const expiry = asset.downloadURL?.match(/[?&]e=(\d+)/)?.[1];
        return expiry !== undefined && (Number(expiry) * 1000) - Date.now() < DOWNLOAD_URL_EXPIRY_MARGIN;
    }

    /**
     * Refreshes the expired download URL of an asset, together with those of the next pending downloads
     * @param asset - The asset that is about to be downloaded
     * @returns A promise, that resolves once the URLs have been refreshed - assets whose file changed remotely or no longer exists keep their URL
     * @throws An iCPSError, in case the lookup failed
     */
    async refreshDownloadURLs(asset: Asset): Promise<void> {
        // Several assets might share the same record
        const batch = new Map<string, Asset[]>();
        for (const candidate of [asset, ...this.pendingDownloads]) {
            if (batch.size >= MAX_LOOKUP_RECORDS) {
                break;
            }

            if (candidate.resourceRecordName !== undefined
                && candidate.zone === asset.zone
                && !this._downloadURLRefreshes.has(candidate)
                && this.isDownloadURLExpired(candidate)) {
                batch.set(candidate.resourceRecordName, [...batch.get(candidate.resourceRecordName) ?? [], candidate]);
            }
        }

        const assets = [...batch.values()].flat();
        const refresh = this.lookupDownloadURLs(asset.zone, batch);
        assets.forEach(refreshing => this._downloadURLRefreshes.set(refreshing, refresh));
        try {
            await refresh;
        } finally {
            assets.forEach(refreshing => this._downloadURLRefreshes.delete(refreshing));
        }
    }

    /**
     * Looks up the provided records and applies their current download URLs
     * @param zone - The zone of the records
     * @param batch - The assets to update, by the name of the record holding their file
     * @throws An iCPSError, in case the lookup failed
     */
    async lookupDownloadURLs(zone: QueryBuilder.Zones, batch: Map<string, Asset[]>): Promise<void> {
        Resources.logger(this).info(`Refreshing expired download URLs of ${batch.size} records`);
        try {
            for (const record of await this.lookupRecords(zone, [...batch.keys()], QueryBuilder.QUERY_KEYS)) {
                const resources = [record?.fields?.resOriginalRes, record?.fields?.resJPEGFullRes, record?.fields?.resVidFullRes];
                for (const asset of batch.get(record?.recordName) ?? []) {
                    const resource = resources.find(resource => resource?.value?.fileChecksum === asset.fileChecksum);
                    asset.downloadURL = resource?.value?.downloadURL ?? asset.downloadURL;
                }
            }
        } catch (err) {
            throw new iCPSError(ICLOUD_PHOTOS_ERR.REFRESH_DOWNLOAD_URL).addCause(err);
        }
    }

    /**
     * Deletes the records in the remote library
     * @remarks Since the shared library currently does not support it's own directory tree / WebUI does not show pictures in folders we only do this for the primary zone, because archiving is only possible of folders
     * @param recordNames - A list of record names that need to be deleted
     * @returns A Promise, that fulfils once the operation has been performed
     * @throws An iCPSError, in case the records could not be deleted
     */
    async deleteAssets(recordNames: string[]) {
        Resources.logger(this).debug(`Deleting ${recordNames.length} assets: ${jsonc.stringify(recordNames)}`);
        await this.performOperation(QueryBuilder.Zones.Primary, `update`, QueryBuilder.getIsDeletedField(), recordNames);
    }
}