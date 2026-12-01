/**
 * This file helps building queries for the iCloud Photos backend service
 */
import {Resources} from "../../resources/main.js";
import type {PhotosAccountZone} from "../../resources/resource-types.js";

/**
 * All relevant record types for this application
 */
export const RECORD_TYPES = {
    PHOTO_MASTER_RECORD: `CPLMaster`,
    PHOTO_ASSET_RECORD: `CPLAsset`,
    PHOTO_ALBUM_RECORD: `CPLAlbum`,
    CONTAINER_RELATION: `CPLContainerRelation`, // Useless at the moment
    PHOTO_RECORDS: `CPLContainerRelationLiveByPosition`, // Record CPLContainerRelationLiveByAssetDate
    ALBUM_RECORDS: `CPLAlbumByPositionLive`,
    INDEX_COUNT: `HyperionIndexCountLookup`,
    ALL_PHOTOS: `CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted`, // CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted
    HIDDEN_PHOTOS: `CPLAssetAndMasterHiddenByAssetDate`,
};

/**
 * The index count IDs used with the `HyperionIndexCountLookup` record type
 */
export const INDEX_COUNT_IDS = {
    /**
     * Counts all photos, excluding hidden and deleted ones
     */
    ALL_PHOTOS: `CPLAssetByAssetDateWithoutHiddenOrDeleted`,
    /**
     * Counts the hidden photos
     */
    HIDDEN_PHOTOS: `CPLAssetHiddenByAssetDate`,
    /**
     * Counts the photos of an album, used with the suffix `:<albumId>`
     */
    ALBUM_PHOTOS: `CPLContainerRelationNotDeletedByAssetDate`,
};

/**
 * All CloudKit indexes this application queries. A failed indexing job of one of these indexes blocks the sync, a failed job of any other index does not.
 */
export const INDEXES_IN_USE: readonly string[] = [
    RECORD_TYPES.PHOTO_RECORDS,
    RECORD_TYPES.ALBUM_RECORDS,
    RECORD_TYPES.ALL_PHOTOS,
    RECORD_TYPES.HIDDEN_PHOTOS,
    ...Object.values(INDEX_COUNT_IDS),
];

/**
 * All relevant desired keys as provided to the backend
 */
const DESIRED_KEYS = {
    RECORD_NAME: `recordName`,
    IS_DELETED: `isDeleted`,
    ORIGINAL_RESOURCE: `resOriginalRes`,
    ORIGINAL_RESOURCE_FILE_TYPE: `resOriginalFileType`,
    JPEG_RESOURCE: `resJPEGFullRes`,
    JPEG_RESOURCE_FILE_TYPE: `resJPEGFullFileType`,
    VIDEO_RESOURCE: `resVidFullRes`,
    VIDEO_RESOURCE_FILE_TYPE: `resVidFullFileType`,
    ENCODED_FILE_NAME: `filenameEnc`,
    FAVORITE: `isFavorite`,
    IS_HIDDEN: `isHidden`,
    ADJUSTMENT_TYPE: `adjustmentType`,
    MASTER_REF: `masterRef`,
};

/**
 * Desired keys, requested in queries in order for this application to be functioning
 */
export const QUERY_KEYS = [
    DESIRED_KEYS.RECORD_NAME,
    DESIRED_KEYS.ORIGINAL_RESOURCE,
    DESIRED_KEYS.ORIGINAL_RESOURCE_FILE_TYPE,
    DESIRED_KEYS.JPEG_RESOURCE,
    DESIRED_KEYS.JPEG_RESOURCE_FILE_TYPE,
    DESIRED_KEYS.VIDEO_RESOURCE,
    DESIRED_KEYS.VIDEO_RESOURCE_FILE_TYPE,
    DESIRED_KEYS.ENCODED_FILE_NAME,
    DESIRED_KEYS.IS_DELETED,
    DESIRED_KEYS.FAVORITE,
    DESIRED_KEYS.IS_HIDDEN,
    DESIRED_KEYS.MASTER_REF,
    DESIRED_KEYS.ADJUSTMENT_TYPE,
];

/**
 * Aliases for the different available libraries
 */
export const Zones = {
    Primary: `PrimaryLibrary`,
    Shared: `SharedLibrary`,
} as const;

/**
 * The values of {@link Zones}
 */
export type Zones = typeof Zones[keyof typeof Zones];

/**
 * Returns the zoneID object needed as part of requests against the iCloudPhotos backend
 * @param zone - The zone details to get
 * @returns
 */
export function getZoneID(zone: Zones): PhotosAccountZone {
    if (zone === Zones.Shared) {
        return Resources.manager().sharedZone;
    }

    return Resources.manager().primaryZone;
}

/**
 * Builds a filter, that reduce the query based on the parentId
 * @param parentId - The parentId (record name) of the parent album
 * @returns The filter required to perform a query
 */
export function getParentFilterForParentId(parentId: string): any {
    return {
        fieldName: `parentId`,
        comparator: `EQUALS`,
        fieldValue: {
            value: parentId,
            type: `STRING`,
        },
    };
}

/**
 * Builds a filter, that defines the sorting of the query
 * @param direction - Optionally the direction of the filter ('ASCENDING' by default)
 * @returns The filter required to perform a query
 */
export function getDirectionFilterForDirection(direction: string = `ASCENDING`): any {
    return {
        fieldName: `direction`,
        comparator: `EQUALS`,
        fieldValue: {
            value: direction,
            type: `STRING`,
        },
    };
}

/**
 * Builds a filter, that will define the start rank of the query
 * @param startRank - The startRank/index of the query
 * @returns The filter object
 */
export function getStartRankFilterForStartRank(startRank: number): any {
    return {
        fieldName: `startRank`,
        comparator: `EQUALS`,
        fieldValue: {
            value: startRank,
            type: `INT64`,
        },
    };
}

/**
 * Builds a filter, that will request the index count of a given folder, if parentId is undefined, all photos will be queried
 * @param parentId - The parentId of the folder
 * @param hidden - If set and parentId is undefined, the hidden photos will be queried instead of all photos
 * @returns The filter object
 */
export function getIndexCountFilter(parentId?: string, hidden: boolean = false): any {
    if (parentId) {
        return {
            fieldName: `indexCountID`,
            comparator: `IN`,
            fieldValue: {
                value: [`${INDEX_COUNT_IDS.ALBUM_PHOTOS}:${parentId}`],
                type: `STRING_LIST`,
            },
        };
    }

    return {
        fieldName: `indexCountID`,
        comparator: `IN`,
        fieldValue: {
            value: [hidden ? INDEX_COUNT_IDS.HIDDEN_PHOTOS : INDEX_COUNT_IDS.ALL_PHOTOS],
            type: `STRING_LIST`,
        },
    };
}

/**
 * Creates the operations field for isDeleted
 * @param value - The value to set the field to - 1 by default
 * @returns The formatted field
 */
export function getIsDeletedField(value: number = 1): any {
    return {
        isDeleted: {
            value,
        },
    };
}