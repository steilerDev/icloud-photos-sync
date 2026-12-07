import mockfs from '../_helpers/mock-fs.helper';
import {describe, test, jest, expect, afterEach, beforeEach} from '@jest/globals';

import {Asset, AssetType} from '../../src/lib/photos-library/model/asset';
import {FileType} from '../../src/lib/photos-library/model/file-type';
import {Album, AlbumType} from '../../src/lib/photos-library/model/album';
import {fetchAndLoadStateReturnValue, diffStateReturnValue, convertCPLAssetsReturnValue, convertCPLAlbumsReturnValue, loadAssetsReturnValue, loadAlbumsReturnValue, resolveHierarchicalDependenciesReturnValue, fetchAllCPLAssetsMastersReturnValue, fetchAllCPLAlbumsReturnValue, getRandomZone} from '../_helpers/sync-engine.helper';
import {type MockedEventManager, type MockedNetworkManager, type MockedResourceManager, type UnknownFunction, prepareResources} from '../_helpers/_general';
import {HttpError, type HttpRequest} from '../../src/lib/resources/http-client';
import {SyncEngineHelper} from '../../src/lib/sync-engine/helper';
import {iCPSEventRuntimeWarning, iCPSEventSyncEngine} from '../../src/lib/resources/events-types';
import {SyncEngine} from '../../src/lib/sync-engine/sync-engine';
import {iCloud} from '../../src/lib/icloud/icloud';
import {PhotosLibrary} from '../../src/lib/photos-library/photos-library';
import {iCPSError} from '../../src/app/error/error';
import {ICLOUD_PHOTOS_ERR, LIBRARY_ERR, SYNC_ERR} from '../../src/app/error/error-codes';

let mockedResourceManager: MockedResourceManager;
let mockedEventManager: MockedEventManager;
let mockedNetworkManager: MockedNetworkManager;
let syncEngine: SyncEngine;

beforeEach(() => {
    const instances = prepareResources()!;

    mockedResourceManager = instances.manager;
    mockedNetworkManager = instances.network;
    mockedEventManager = instances.event;

    mockfs({});
    syncEngine = new SyncEngine(new iCloud(), new PhotosLibrary());
});

afterEach(() => {
    mockfs.restore();
});

describe(`Coordination`, () => {
    beforeEach(() => {
        mockedNetworkManager.settleCCYLimiter = jest.fn<typeof mockedNetworkManager.settleCCYLimiter>();
        syncEngine.icloud.setupAccount = jest.fn<typeof syncEngine.icloud.setupAccount>();
        syncEngine.icloud.getReady = jest.fn<typeof syncEngine.icloud.getReady>()
            .mockResolvedValue(true);
    });

    describe(`Sync`, () => {
        test(`Successful on first try`, async () => {
            const startEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.START);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockResolvedValue();
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);
            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);

            await syncEngine.sync();

            expect(startEvent).toHaveBeenCalledTimes(1);
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(1);
            expect(syncEngine.diffState).toHaveBeenCalledWith(...fetchAndLoadStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenCalledWith(...diffStateReturnValue);
            expect(doneEvent).toHaveBeenCalledTimes(1);
            expect(mockedNetworkManager.settleCCYLimiter).not.toHaveBeenCalled();
            expect(retryEvent).not.toHaveBeenCalled();
            expect(syncEngine.icloud.setupAccount).not.toHaveBeenCalled();
        });

        test(`Reach maximum retries`, async () => {
            mockedResourceManager._resources.maxRetries = 4;

            const startEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.START);
            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);

            const request = {method: `POST`, url: `/test`, fullURL: `/test`, headers: {}, startedAt: 0} as HttpRequest;
            const error = HttpError.fromResponse({status: 421, statusText: ``, headers: {}, data: ``, text: ``, config: request});
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockRejectedValueOnce(error)
                .mockRejectedValueOnce(error)
                .mockRejectedValueOnce(error)
                .mockRejectedValueOnce(error)
                .mockResolvedValue();

            await expect(syncEngine.sync()).rejects.toEqual(new Error(`Sync did not complete successfully within expected amount of tries`));

            expect(startEvent).toHaveBeenCalled();
            expect(retryEvent).toHaveBeenCalledTimes(4);
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(4);
            expect(syncEngine.diffState).toHaveBeenCalledTimes(4);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(1, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(2, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(3, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(4, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenCalledTimes(4);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(1, ...diffStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(2, ...diffStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(3, ...diffStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(4, ...diffStateReturnValue);
            expect(mockedNetworkManager.settleCCYLimiter).toHaveBeenCalledTimes(4);
            expect(syncEngine.icloud.setupAccount).toHaveBeenCalledTimes(4);
        });

        test.each([
            {
                error: new HttpError(`Bad Response`, `ERR_BAD_RESPONSE`, {method: `GET`, url: `/test`, fullURL: `/test`, headers: {}, startedAt: 0}),
                expectedError: new iCPSError(SYNC_ERR.NETWORK),
                desc: `Network error`,
            }, {
                error: new Error(`Unknown error`),
                expectedError: new iCPSError(SYNC_ERR.UNKNOWN),
                desc: `Unknown error`,
            },
        ])(`Perform retry - $desc`, async ({error, expectedError}) => {
            const startEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.START);
            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockRejectedValueOnce(error)
                .mockResolvedValueOnce();
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);

            await syncEngine.sync();

            expect(startEvent).toHaveBeenCalled();
            expect(retryEvent).toHaveBeenCalledWith(2, expectedError);
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(2);
            expect(syncEngine.diffState).toHaveBeenCalledTimes(2);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(1, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(2, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenCalledTimes(2);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(1, ...diffStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(2, ...diffStateReturnValue);
            expect(mockedNetworkManager.settleCCYLimiter).toHaveBeenCalledTimes(1);
            expect(syncEngine.icloud.setupAccount).toHaveBeenCalledTimes(1);
            expect(doneEvent).toHaveBeenCalledTimes(1);
        });

        test(`Refresh remote state without consuming a retry, if download URLs expired after progress`, async () => {
            mockedResourceManager._resources.maxRetries = 1;

            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            const refreshEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.REFRESH);
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockImplementationOnce(async () => {
                    syncEngine._writtenAssets = 5;
                    throw new iCPSError(SYNC_ERR.DOWNLOAD_URL_EXPIRED);
                })
                .mockImplementationOnce(async () => {
                    syncEngine._writtenAssets = 3;
                    throw new iCPSError(SYNC_ERR.DOWNLOAD_URL_EXPIRED);
                })
                .mockResolvedValue();

            await syncEngine.sync();

            expect(refreshEvent).toHaveBeenCalledTimes(2);
            expect(refreshEvent).toHaveBeenNthCalledWith(1, 5);
            expect(refreshEvent).toHaveBeenNthCalledWith(2, 3);
            expect(retryEvent).not.toHaveBeenCalled();
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(3);
            expect(syncEngine.writeState).toHaveBeenCalledTimes(3);
            expect(mockedNetworkManager.settleCCYLimiter).toHaveBeenCalledTimes(2);
            expect(syncEngine.icloud.setupAccount).not.toHaveBeenCalled();
            expect(doneEvent).toHaveBeenCalledTimes(1);
        });

        test(`Count downloads completing while settling as progress, if download URLs expired`, async () => {
            mockedResourceManager._resources.maxRetries = 1;

            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            const refreshEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.REFRESH);
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);
            mockedNetworkManager.settleCCYLimiter = jest.fn<typeof mockedNetworkManager.settleCCYLimiter>()
                .mockImplementationOnce(async () => {
                    // Download that was already running when the URL of another asset expired
                    syncEngine._writtenAssets = 1;
                });
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockRejectedValueOnce(new iCPSError(SYNC_ERR.DOWNLOAD_URL_EXPIRED))
                .mockResolvedValue();

            await syncEngine.sync();

            expect(refreshEvent).toHaveBeenCalledWith(1);
            expect(retryEvent).not.toHaveBeenCalled();
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(2);
            expect(syncEngine.icloud.setupAccount).not.toHaveBeenCalled();
            expect(doneEvent).toHaveBeenCalledTimes(1);
        });

        test(`Count expired download URLs as retry, if no progress was made`, async () => {
            mockedResourceManager._resources.maxRetries = 2;

            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            const refreshEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.REFRESH);
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockRejectedValueOnce(new iCPSError(SYNC_ERR.DOWNLOAD_URL_EXPIRED))
                .mockResolvedValue();

            await syncEngine.sync();

            expect(refreshEvent).not.toHaveBeenCalled();
            expect(retryEvent).toHaveBeenCalledWith(2, new iCPSError(SYNC_ERR.NETWORK));
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(2);
            expect(mockedNetworkManager.settleCCYLimiter).toHaveBeenCalledTimes(1);
            expect(syncEngine.icloud.setupAccount).toHaveBeenCalledTimes(1);
            expect(doneEvent).toHaveBeenCalledTimes(1);
        });

        test(`MFA timeout after retry`, async () => {
            syncEngine.icloud.getReady = jest.fn<typeof syncEngine.icloud.getReady>()
                .mockResolvedValue(false);

            const error = new Error();

            const startEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.START);
            const retryEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.RETRY);
            syncEngine.fetchAndLoadState = jest.fn<typeof syncEngine.fetchAndLoadState>()
                .mockResolvedValue(fetchAndLoadStateReturnValue);
            syncEngine.diffState = jest.fn<typeof syncEngine.diffState>()
                .mockResolvedValue(diffStateReturnValue);
            syncEngine.writeState = jest.fn<typeof syncEngine.writeState>()
                .mockRejectedValue(error);
            const doneEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DONE);

            await expect(syncEngine.sync()).resolves.toEqual([[], []]);

            expect(startEvent).toHaveBeenCalled();
            expect(retryEvent).toHaveBeenCalledWith(2, expect.objectContaining({message: `Unknown error during sync`}));
            expect(syncEngine.fetchAndLoadState).toHaveBeenCalledTimes(1);
            expect(syncEngine.diffState).toHaveBeenCalledTimes(1);
            expect(syncEngine.diffState).toHaveBeenNthCalledWith(1, ...fetchAndLoadStateReturnValue);
            expect(syncEngine.writeState).toHaveBeenCalledTimes(1);
            expect(syncEngine.writeState).toHaveBeenNthCalledWith(1, ...diffStateReturnValue);
            expect(mockedNetworkManager.settleCCYLimiter).toHaveBeenCalledTimes(1);
            expect(syncEngine.icloud.setupAccount).toHaveBeenCalledTimes(1);
            expect(doneEvent).not.toHaveBeenCalled();
        });
    });

    test(`Fetch & Load State`, async () => {
        const fetchNLoadEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.FETCH_N_LOAD);

        const convertCPLAlbumsOriginal = SyncEngineHelper.convertCPLAlbums;
        const convertCPLAssetsOriginal = SyncEngineHelper.convertCPLAssets;

        syncEngine.icloud.photos.fetchAllCPLAssetsMasters = jest.fn<typeof syncEngine.icloud.photos.fetchAllCPLAssetsMasters>()
            .mockResolvedValue(fetchAllCPLAssetsMastersReturnValue);
        SyncEngineHelper.convertCPLAssets = jest.fn<typeof SyncEngineHelper.convertCPLAssets>()
            .mockReturnValue(convertCPLAssetsReturnValue);

        syncEngine.icloud.photos.fetchAllCPLAlbums = jest.fn<typeof syncEngine.icloud.photos.fetchAllCPLAlbums>()
            .mockResolvedValue(fetchAllCPLAlbumsReturnValue);
        SyncEngineHelper.convertCPLAlbums = jest.fn<typeof SyncEngineHelper.convertCPLAlbums>()
            .mockReturnValue(convertCPLAlbumsReturnValue);

        syncEngine.photosLibrary.loadAssets = jest.fn<typeof syncEngine.photosLibrary.loadAssets>()
            .mockResolvedValue(loadAssetsReturnValue);

        syncEngine.photosLibrary.loadAlbums = jest.fn<typeof syncEngine.photosLibrary.loadAlbums>()
            .mockResolvedValue(loadAlbumsReturnValue);

        const fetchNLoadCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.FETCH_N_LOAD_COMPLETED);

        const result = await syncEngine.fetchAndLoadState();

        expect(fetchNLoadEvent).toHaveBeenCalledTimes(1);
        expect(syncEngine.icloud.photos.fetchAllCPLAssetsMasters).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.convertCPLAssets).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.convertCPLAssets).toHaveBeenCalledWith(...fetchAllCPLAssetsMastersReturnValue);
        expect(syncEngine.icloud.photos.fetchAllCPLAlbums).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.convertCPLAlbums).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.convertCPLAlbums).toHaveBeenCalledWith(fetchAllCPLAlbumsReturnValue);
        expect(syncEngine.photosLibrary.loadAssets).toHaveBeenCalledTimes(1);
        expect(syncEngine.photosLibrary.loadAlbums).toHaveBeenCalledTimes(1);
        expect(fetchNLoadCompletedEvent).toHaveBeenCalledTimes(1);
        expect(fetchNLoadCompletedEvent).toHaveBeenCalledWith(1, 1, 1, 1);
        expect(result).toEqual([convertCPLAssetsReturnValue, convertCPLAlbumsReturnValue, loadAssetsReturnValue, loadAlbumsReturnValue]);

        SyncEngineHelper.convertCPLAlbums = convertCPLAlbumsOriginal;
        SyncEngineHelper.convertCPLAssets = convertCPLAssetsOriginal;
    });

    test(`Fetch & Load State - Waits for all fetches to settle on failure`, async () => {
        const albumsRequest = Promise.withResolvers<any[]>();
        syncEngine.icloud.photos.fetchAllCPLAssetsMasters = jest.fn<typeof syncEngine.icloud.photos.fetchAllCPLAssetsMasters>()
            .mockRejectedValue(new Error(`Throttled`));
        syncEngine.icloud.photos.fetchAllCPLAlbums = jest.fn<typeof syncEngine.icloud.photos.fetchAllCPLAlbums>()
            .mockReturnValue(albumsRequest.promise);
        syncEngine.photosLibrary.loadAssets = jest.fn<typeof syncEngine.photosLibrary.loadAssets>()
            .mockResolvedValue(loadAssetsReturnValue);
        syncEngine.photosLibrary.loadAlbums = jest.fn<typeof syncEngine.photosLibrary.loadAlbums>()
            .mockResolvedValue(loadAlbumsReturnValue);
        const fetchNLoadCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.FETCH_N_LOAD_COMPLETED);

        let settled = false;
        const result = syncEngine.fetchAndLoadState().finally(() => {
            settled = true;
        });

        // The album fetch is still running, so the failed asset fetch must not settle the attempt
        await new Promise(resolve => setImmediate(resolve));
        expect(settled).toBe(false);

        albumsRequest.resolve([]);
        await expect(result).rejects.toThrow(/^Throttled$/);
        expect(fetchNLoadCompletedEvent).not.toHaveBeenCalled();
    });

    test(`Diff state`, async () => {
        const getProcessingQueuesOriginal = SyncEngineHelper.getProcessingQueues;
        const resolveHierarchicalDependenciesOriginal = SyncEngineHelper.resolveHierarchicalDependencies;
        const removeDuplicateAssetsOriginal = SyncEngineHelper.removeDuplicateAssets;

        const diffStartEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DIFF);
        SyncEngineHelper.getProcessingQueues = jest.fn<typeof SyncEngineHelper.getProcessingQueues<any>>()
            .mockReturnValue([[], [], []]);
        SyncEngineHelper.resolveHierarchicalDependencies = jest.fn<typeof SyncEngineHelper.resolveHierarchicalDependencies>()
            .mockReturnValue(resolveHierarchicalDependenciesReturnValue);
        SyncEngineHelper.removeDuplicateAssets = jest.fn<typeof SyncEngineHelper.removeDuplicateAssets>()
            .mockReturnValue([[], [], []]);
        const diffCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.DIFF_COMPLETED);

        const result = await syncEngine.diffState(...fetchAndLoadStateReturnValue);

        expect(diffStartEvent).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.getProcessingQueues).toHaveBeenCalledTimes(2);
        expect(SyncEngineHelper.getProcessingQueues).toHaveBeenNthCalledWith(1, fetchAndLoadStateReturnValue[0], fetchAndLoadStateReturnValue[2]);
        expect(SyncEngineHelper.getProcessingQueues).toHaveBeenNthCalledWith(2, fetchAndLoadStateReturnValue[1], fetchAndLoadStateReturnValue[3]);
        expect(SyncEngineHelper.removeDuplicateAssets).toHaveBeenCalledTimes(1);
        expect(SyncEngineHelper.removeDuplicateAssets).toHaveBeenCalledWith([[], [], []]);
        expect(SyncEngineHelper.resolveHierarchicalDependencies).toHaveBeenCalledTimes(1);
        expect(diffCompletedEvent).toHaveBeenCalledTimes(1);
        expect(result).toEqual([[[], [], []], resolveHierarchicalDependenciesReturnValue]);

        SyncEngineHelper.getProcessingQueues = getProcessingQueuesOriginal;
        SyncEngineHelper.resolveHierarchicalDependencies = resolveHierarchicalDependenciesOriginal;
        SyncEngineHelper.removeDuplicateAssets = removeDuplicateAssetsOriginal;
    });

    test.each([
        {desc: `deletes local assets missing remotely, if indexing is finished`, indexingInProgress: false, deleted: [`missing`], kept: [`present`]},
        {desc: `defers deletion of local assets missing remotely, if indexing is in progress`, indexingInProgress: true, deleted: [], kept: [`present`, `missing`]},
    ])(`Diff state $desc`, async ({indexingInProgress, deleted, kept}) => {
        const asset = (checksum: string) => new Asset(checksum, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test`, `somekey`, checksum, `https://icloud.com`, `somerecordname`, false);
        const present = asset(`present`);
        const missing = asset(`missing`);
        syncEngine.icloud.photos.indexingInProgress = indexingInProgress;

        const [[toBeDeleted, toBeAdded, toBeKept]] = await syncEngine.diffState([present], [], {[present.getUUID()]: present, [missing.getUUID()]: missing}, {});

        expect(toBeDeleted.map(a => a.fileChecksum)).toEqual(deleted);
        expect(toBeAdded).toEqual([]);
        expect(toBeKept.map(a => a.fileChecksum)).toEqual(kept);
    });

    test(`Write state`, async () => {
        syncEngine.writeAssets = jest.fn<typeof syncEngine.writeAssets>()
            .mockResolvedValue();
        syncEngine.writeAlbums = jest.fn<typeof syncEngine.writeAlbums>()
            .mockResolvedValue();

        const writeEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE);
        const writeAssetsEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_ASSETS);
        const writeAssetsCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_ASSETS_COMPLETED);
        const writeAlbumsEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_ALBUMS);
        const writeAlbumCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_ALBUMS_COMPLETED);
        const writeCompletedEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_COMPLETED);

        await syncEngine.writeState(...diffStateReturnValue);

        expect(writeEvent).toHaveBeenCalledTimes(1);
        expect(writeAssetsEvent).toHaveBeenCalledTimes(1);
        expect(writeAssetsEvent).toHaveBeenCalledWith(1, 1, 1);
        expect(syncEngine.writeAssets).toHaveBeenCalledTimes(1);
        expect(syncEngine.writeAssets).toHaveBeenCalledWith(diffStateReturnValue[0]);
        expect(writeAssetsCompletedEvent).toHaveBeenCalledTimes(1);
        expect(writeAlbumsEvent).toHaveBeenCalledTimes(1);
        expect(writeAlbumsEvent).toHaveBeenCalledWith(1, 1, 1);
        expect(syncEngine.writeAlbums).toHaveBeenCalledTimes(1);
        expect(syncEngine.writeAlbums).toHaveBeenCalledWith(diffStateReturnValue[1]);
        expect(writeAlbumCompletedEvent).toHaveBeenCalledTimes(1);
        expect(writeCompletedEvent).toHaveBeenCalledTimes(1);
    });
});

describe(`Handle processing queue`, () => {
    describe(`Handle asset queue`, () => {
        let writeAssetCompleteEvent: jest.Mock<UnknownFunction>;
        let writeAssetErrorEvent: jest.Mock<UnknownFunction>;

        beforeEach(() => {
            syncEngine.photosLibrary.deleteAsset = jest.fn<typeof syncEngine.photosLibrary.deleteAsset>()
                .mockResolvedValue();
            syncEngine.icloud.photos.downloadAsset = jest.fn<typeof syncEngine.icloud.photos.downloadAsset>()
                .mockResolvedValue();

            writeAssetCompleteEvent = mockedEventManager.spyOnEvent(iCPSEventSyncEngine.WRITE_ASSET_COMPLETED);
            writeAssetErrorEvent = mockedEventManager.spyOnEvent(iCPSEventRuntimeWarning.WRITE_ASSET_ERROR);
        });

        test(`Empty processing queue`, async () => {
            await syncEngine.writeAssets([[], [], []]);

            expect(syncEngine.photosLibrary.deleteAsset).not.toHaveBeenCalled();
            expect(syncEngine.icloud.photos.downloadAsset).not.toHaveBeenCalled();
            expect(writeAssetCompleteEvent).not.toHaveBeenCalled();
        });

        test(`Only deleting`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            const asset3 = new Asset(`somechecksum3`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test3`, `somekey`, `somechecksum3`, `https://icloud.com`, `somerecordname3`, false);
            const toBeDeleted = [asset1, asset2, asset3];

            await syncEngine.writeAssets([toBeDeleted, [], []]);

            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(1, asset1, false);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(2, asset2, false);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(3, asset3, false);
            expect(syncEngine.icloud.photos.downloadAsset).not.toHaveBeenCalled();
            expect(writeAssetCompleteEvent).not.toHaveBeenCalled();
        });

        test(`Only adding`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            asset2.verify = jest.fn<typeof asset2.verify>();
            const asset3 = new Asset(`somechecksum3`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test3`, `somekey`, `somechecksum3`, `https://icloud.com`, `somerecordname3`, false);
            asset3.verify = jest.fn<typeof asset3.verify>();
            const toBeAdded = [asset1, asset2, asset3];

            await syncEngine.writeAssets([[], toBeAdded, []]);

            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(1, asset1);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(2, asset2);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(3, asset3);

            expect(writeAssetCompleteEvent).toHaveBeenCalledTimes(3);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(1, `somechecksum1`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(2, `somechecksum2`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(3, `somechecksum3`);
            expect(syncEngine._writtenAssets).toBe(3);

            expect(writeAssetErrorEvent).not.toHaveBeenCalled();

            expect(syncEngine.photosLibrary.deleteAsset).not.toHaveBeenCalled();
        });

        test(`Only adding with verification error`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            asset2.verify = jest.fn<typeof asset2.verify>();
            const asset3 = new Asset(`somechecksum3`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test3`, `somekey`, `somechecksum3`, `https://icloud.com`, `somerecordname3`, false);
            asset3.verify = jest.fn<typeof asset3.verify>()
                .mockRejectedValue(new iCPSError(LIBRARY_ERR.ASSET_SIZE));

            const toBeAdded = [asset1, asset2, asset3];

            await syncEngine.writeAssets([[], toBeAdded, []]);

            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(1, asset1);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(2, asset2);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(3, asset3);

            expect(writeAssetErrorEvent).toHaveBeenCalledTimes(1);

            expect(writeAssetCompleteEvent).toHaveBeenCalledTimes(2);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(1, `somechecksum1`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(2, `somechecksum2`);

            expect(syncEngine.photosLibrary.deleteAsset).not.toHaveBeenCalled();
        });

        test(`Only adding with download error`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            asset2.verify = jest.fn<typeof asset2.verify>();
            const asset3 = new Asset(`somechecksum3`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test3`, `somekey`, `somechecksum3`, `https://icloud.com`, `somerecordname3`, false);
            asset3.verify = jest.fn<typeof asset3.verify>();

            const downloadError = new HttpError(`socket hang up`, `ECONNRESET`, {method: `GET`, url: `https://icloud.com`, fullURL: `https://icloud.com`, headers: {}, startedAt: 0});
            syncEngine.icloud.photos.downloadAsset = jest.fn<typeof syncEngine.icloud.photos.downloadAsset>()
                .mockResolvedValueOnce()
                .mockRejectedValueOnce(downloadError)
                .mockResolvedValueOnce();

            const toBeAdded = [asset1, asset2, asset3];

            await syncEngine.writeAssets([[], toBeAdded, []]);

            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(1, asset1);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(2, asset2);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(3, asset3);

            expect(asset2.verify).not.toHaveBeenCalled();
            expect(writeAssetErrorEvent).toHaveBeenCalledTimes(1);
            expect(writeAssetErrorEvent).toHaveBeenCalledWith(downloadError, asset2);

            expect(writeAssetCompleteEvent).toHaveBeenCalledTimes(2);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(1, `somechecksum1`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(2, `somechecksum3`);
            expect(syncEngine._writtenAssets).toBe(2);

            expect(syncEngine.photosLibrary.deleteAsset).not.toHaveBeenCalled();
        });

        test(`Only adding with file system error`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();

            const fsError = Object.assign(new Error(`ENOSPC: no space left on device`), {code: `ENOSPC`});
            syncEngine.icloud.photos.downloadAsset = jest.fn<typeof syncEngine.icloud.photos.downloadAsset>()
                .mockRejectedValue(fsError);

            await expect(syncEngine.writeAssets([[], [asset1], []])).rejects.toBe(fsError);

            expect(writeAssetErrorEvent).not.toHaveBeenCalled();
            expect(writeAssetCompleteEvent).not.toHaveBeenCalled();
        });

        test(`Provides pending downloads and refreshes the remote state, if download URLs could not be refreshed`, async () => {
            const asset = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone());
            const refreshError = new iCPSError(ICLOUD_PHOTOS_ERR.REFRESH_DOWNLOAD_URL);
            syncEngine.icloud.photos.downloadAsset = jest.fn<typeof syncEngine.icloud.photos.downloadAsset>()
                .mockRejectedValue(refreshError);

            await expect(syncEngine.writeAssets([[], [asset], []])).rejects.toMatchObject({
                code: SYNC_ERR.DOWNLOAD_URL_EXPIRED.code,
                cause: refreshError,
            });

            expect([...syncEngine.icloud.photos.pendingDownloads]).toEqual([asset]);
            expect(writeAssetErrorEvent).not.toHaveBeenCalled();
        });

        test(`Only adding with expired download URL`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            asset2.verify = jest.fn<typeof asset2.verify>();

            const request = {method: `GET`, url: `https://icloud.com`, fullURL: `https://icloud.com`, headers: {}, startedAt: 0} as HttpRequest;
            const expiredError = HttpError.fromResponse({status: 410, statusText: `Gone`, headers: {}, data: ``, text: ``, config: request});
            syncEngine.icloud.photos.downloadAsset = jest.fn<typeof syncEngine.icloud.photos.downloadAsset>()
                .mockResolvedValueOnce()
                .mockRejectedValueOnce(expiredError);

            await expect(syncEngine.writeAssets([[], [asset1, asset2], []])).rejects.toMatchObject({
                code: SYNC_ERR.DOWNLOAD_URL_EXPIRED.code,
                cause: expiredError,
            });

            expect(writeAssetCompleteEvent).toHaveBeenCalledTimes(1);
            expect(writeAssetCompleteEvent).toHaveBeenCalledWith(`somechecksum1`);
            expect(writeAssetErrorEvent).not.toHaveBeenCalled();
            expect(syncEngine._writtenAssets).toBe(1);
        });

        test(`Adding & deleting`, async () => {
            const asset1 = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            asset1.verify = jest.fn<typeof asset1.verify>();
            const asset2 = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);
            asset2.verify = jest.fn<typeof asset2.verify>();
            const asset3 = new Asset(`somechecksum3`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test3`, `somekey`, `somechecksum3`, `https://icloud.com`, `somerecordname3`, false);
            asset3.verify = jest.fn<typeof asset3.verify>();
            const asset4 = new Asset(`somechecksum4`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test4`, `somekey`, `somechecksum4`, `https://icloud.com`, `somerecordname4`, false);
            const asset5 = new Asset(`somechecksum5`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.EDIT, `test5`, `somekey`, `somechecksum5`, `https://icloud.com`, `somerecordname5`, false);
            const asset6 = new Asset(`somechecksum6`, 42, FileType.fromExtension(`png`), 42, getRandomZone(), AssetType.ORIG, `test6`, `somekey`, `somechecksum6`, `https://icloud.com`, `somerecordname6`, false);
            const toBeAdded = [asset1, asset2, asset3];
            const toBeDeleted = [asset4, asset5, asset6];

            await syncEngine.writeAssets([toBeDeleted, toBeAdded, []]);

            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(1, asset1);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(2, asset2);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenNthCalledWith(3, asset3);

            expect(writeAssetCompleteEvent).toHaveBeenCalledTimes(3);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(1, `somechecksum1`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(2, `somechecksum2`);
            expect(writeAssetCompleteEvent).toHaveBeenNthCalledWith(3, `somechecksum3`);

            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenCalledTimes(3);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(1, asset4, false);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(2, asset5, false);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(3, asset6, false);
        });

        test(`Permanently delete replaced assets`, async () => {
            const zone = getRandomZone();
            const localAsset = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 42, zone, AssetType.ORIG, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            const remoteAsset = new Asset(`somechecksum1`, 42, FileType.fromExtension(`png`), 43, zone, AssetType.ORIG, `test1`, `somekey`, `somechecksum1`, `https://icloud.com`, `somerecordname1`, false);
            remoteAsset.verify = jest.fn<typeof remoteAsset.verify>();
            const deletedAsset = new Asset(`somechecksum2`, 42, FileType.fromExtension(`png`), 42, zone, AssetType.ORIG, `test2`, `somekey`, `somechecksum2`, `https://icloud.com`, `somerecordname2`, false);

            await syncEngine.writeAssets([[localAsset, deletedAsset], [remoteAsset], []]);

            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenCalledTimes(2);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(1, localAsset, true);
            expect(syncEngine.photosLibrary.deleteAsset).toHaveBeenNthCalledWith(2, deletedAsset, false);
            expect(syncEngine.icloud.photos.downloadAsset).toHaveBeenCalledWith(remoteAsset);
        });
    });

    describe(`Handle album queue`, () => {
        beforeEach(() => {
            syncEngine.photosLibrary.cleanArchivedOrphans = jest.fn<typeof syncEngine.photosLibrary.cleanArchivedOrphans>()
                .mockResolvedValue();
            syncEngine.photosLibrary.stashArchivedAlbum = jest.fn<typeof syncEngine.photosLibrary.stashArchivedAlbum>()
                .mockReturnValue({} as any);
            syncEngine.photosLibrary.retrieveStashedAlbum = jest.fn<typeof syncEngine.photosLibrary.retrieveStashedAlbum>()
                .mockReturnValue({} as any);
            syncEngine.photosLibrary.writeAlbum = jest.fn<typeof syncEngine.photosLibrary.writeAlbum>()
                .mockReturnValue();
            syncEngine.photosLibrary.deleteAlbum = jest.fn<typeof syncEngine.photosLibrary.deleteAlbum>()
                .mockReturnValue();
        });

        test(`Empty processing queue`, async () => {
            await syncEngine.writeAlbums([[], [], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.deleteAlbum).not.toHaveBeenCalled();
        });

        test(`Only deleting`, async () => {
            const albumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
            const albumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
            const albumChildChild = new Album(`someUUID1-1-1`, AlbumType.ALBUM, `someAlbumName3`, `someUUID1-1`);
            // The order here does not matter
            await syncEngine.writeAlbums([[albumChild, albumChildChild, albumParent], [], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the furthest node
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(1, albumChildChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(2, albumChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(3, albumParent);
        });

        test(`Only adding`, async () => {
            const albumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
            const albumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
            const albumChildChild = new Album(`someUUID1-1-1`, AlbumType.ALBUM, `someAlbumName3`, `someUUID1-1`);
            // The order here does not matter
            await syncEngine.writeAlbums([[], [albumChild, albumChildChild, albumParent], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.deleteAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the furthest node
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(1, albumParent);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(2, albumChild);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(3, albumChildChild);
        });

        test(`Adding & deleting`, async () => {
            const addAlbumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
            const addAlbumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
            const addAlbumChildChild = new Album(`someUUID1-1-1`, AlbumType.ALBUM, `someAlbumName3`, `someUUID1-1`);
            const removeAlbumParent = new Album(`someUUID2`, AlbumType.ALBUM, `someAlbumName4`, ``);
            const removeAlbumChild = new Album(`someUUID2-1`, AlbumType.ALBUM, `someAlbumName5`, `someUUID2`);
            const removeAlbumChildChild = new Album(`someUUID2-1-1`, AlbumType.ALBUM, `someAlbumName6`, `someUUID2-1`);
            // The order here does not matter
            await syncEngine.writeAlbums([[removeAlbumChild, removeAlbumParent, removeAlbumChildChild], [addAlbumChild, addAlbumParent, addAlbumChildChild], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();

            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the furthest node
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(1, removeAlbumChildChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(2, removeAlbumChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(3, removeAlbumParent);

            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the closest node
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(1, addAlbumParent);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(2, addAlbumChild);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(3, addAlbumChildChild);
        });

        test(`Adding - Warning fired on error`, async () => {
            const warnEvent = mockedEventManager.spyOnEvent(iCPSEventRuntimeWarning.WRITE_ALBUM_ERROR);

            const addAlbumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
            const addAlbumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
            const addAlbumChildChild = new Album(`someUUID1-1-1`, AlbumType.ALBUM, `someAlbumName3`, `someUUID1-1`);

            syncEngine.photosLibrary.writeAlbum = jest.fn<typeof syncEngine.photosLibrary.writeAlbum>()
                .mockImplementationOnce(() => {
                    throw new Error(`Unable to write album`);
                });

            // The order here does not matter
            await syncEngine.writeAlbums([[], [addAlbumChild, addAlbumParent, addAlbumChildChild], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();

            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(0);

            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the closest node
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(1, addAlbumParent);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(2, addAlbumChild);
            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenNthCalledWith(3, addAlbumChildChild);

            expect(warnEvent).toHaveBeenCalled();
        });

        test(`Deleting - HANDLER_EVENT fired on error`, async () => {
            const warnEvent = mockedEventManager.spyOnEvent(iCPSEventRuntimeWarning.WRITE_ALBUM_ERROR);

            const removeAlbumParent = new Album(`someUUID2`, AlbumType.ALBUM, `someAlbumName4`, ``);
            const removeAlbumChild = new Album(`someUUID2-1`, AlbumType.ALBUM, `someAlbumName5`, `someUUID2`);
            const removeAlbumChildChild = new Album(`someUUID2-1-1`, AlbumType.ALBUM, `someAlbumName6`, `someUUID2-1`);

            syncEngine.photosLibrary.deleteAlbum = jest.fn<typeof syncEngine.photosLibrary.deleteAlbum>()
                .mockImplementationOnce(() => {
                    throw new Error(`Unable to delete album`);
                });

            // The order here does not matter
            await syncEngine.writeAlbums([[removeAlbumChild, removeAlbumParent, removeAlbumChildChild], [], []]);

            expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
            expect(syncEngine.photosLibrary.stashArchivedAlbum).not.toHaveBeenCalled();
            expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();

            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(3);
            // Needs to be called from the furthest node
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(1, removeAlbumChildChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(2, removeAlbumChild);
            expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(3, removeAlbumParent);

            expect(syncEngine.photosLibrary.writeAlbum).toHaveBeenCalledTimes(0);

            expect(warnEvent).toHaveBeenCalledTimes(1);
        });

        describe(`Archive albums`, () => {
            test(`Remote album (locally archived) deleted`, async () => {
                const albumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
                const albumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
                const albumChildChild = new Album(`someUUID1-1-1`, AlbumType.ARCHIVED, `someAlbumName3`, `someUUID1-1`);
                // The order here does not matter
                await syncEngine.writeAlbums([[albumChild, albumChildChild, albumParent], [], []]);

                expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();
                expect(syncEngine.photosLibrary.retrieveStashedAlbum).not.toHaveBeenCalled();
                expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();

                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenCalledTimes(1);
                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenNthCalledWith(1, albumChildChild);

                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(2);
                // Needs to be called from the furthest node
                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(1, albumChild);
                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(2, albumParent);
            });

            test(`Remote album (locally archived) moved`, async () => {
                const removedAlbumParent = new Album(`someUUID1`, AlbumType.ALBUM, `someAlbumName1`, ``);
                const removedAlbumChild = new Album(`someUUID1-1`, AlbumType.ALBUM, `someAlbumName2`, `someUUID1`);
                const removedAlbumChildChild = new Album(`someUUID1-1-1`, AlbumType.ARCHIVED, `someAlbumName3`, `someUUID1-1`);
                const newAlbum = removedAlbumChildChild;
                // The order here does not matter
                await syncEngine.writeAlbums([[removedAlbumParent, removedAlbumChild, removedAlbumChildChild], [newAlbum], []]);

                expect(syncEngine.photosLibrary.cleanArchivedOrphans).toHaveBeenCalled();

                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenCalledTimes(2);
                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(1, removedAlbumChild);
                expect(syncEngine.photosLibrary.deleteAlbum).toHaveBeenNthCalledWith(2, removedAlbumParent);

                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenCalledTimes(1);
                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenNthCalledWith(1, removedAlbumChildChild);

                expect(syncEngine.photosLibrary.retrieveStashedAlbum).toHaveBeenCalledTimes(1);
                expect(syncEngine.photosLibrary.retrieveStashedAlbum).toHaveBeenNthCalledWith(1, newAlbum);

                expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();
            });

            test(`Retrieving from stash - Unable to retrieve album`, async () => {
                const album1 = new Album(`someUUID1`, AlbumType.ARCHIVED, `someAlbumName1`, ``);
                const album2 = new Album(`someUUID2`, AlbumType.ARCHIVED, `someAlbumName2`, ``);

                syncEngine.photosLibrary.retrieveStashedAlbum = jest.fn<typeof syncEngine.photosLibrary.retrieveStashedAlbum>()
                    .mockImplementationOnce(() => {
                        throw new Error(`Unable to retrieve album`);
                    });

                await expect(syncEngine.writeAlbums([[], [album1, album2], []])).rejects.toThrow(/^Unable to retrieve stashed archived album$/);

                expect(syncEngine.photosLibrary.retrieveStashedAlbum).toHaveBeenCalledTimes(1);
                expect(syncEngine.photosLibrary.retrieveStashedAlbum).toHaveBeenNthCalledWith(1, album1);

                expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();
            });

            test(`Stash - Unable to stash album`, async () => {
                const album1 = new Album(`someUUID1`, AlbumType.ARCHIVED, `someAlbumName1`, ``);
                const album2 = new Album(`someUUID2`, AlbumType.ARCHIVED, `someAlbumName2`, ``);

                syncEngine.photosLibrary.stashArchivedAlbum = jest.fn<typeof syncEngine.photosLibrary.stashArchivedAlbum>()
                    .mockImplementationOnce(() => {
                        throw new Error(`Unable to retrieve album`);
                    });

                await expect(() => syncEngine.writeAlbums([[album1, album2], [], []])).rejects.toThrow(/^Unable to stash archived album$/);

                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenCalledTimes(1);
                expect(syncEngine.photosLibrary.stashArchivedAlbum).toHaveBeenNthCalledWith(1, album2);

                expect(syncEngine.photosLibrary.writeAlbum).not.toHaveBeenCalled();
            });
        });
    });
});