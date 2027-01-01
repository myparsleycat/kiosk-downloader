import path from "node:path";
import { performance } from "node:perf_hooks";

import { moveFileOverwrite, writeEmptyFile } from "@main/lib/asar-safe-fs";
import { logCaughtError } from "@main/lib/logged-error";
import type { FileDownloadStatus } from "@shared/types";
import { toErrorMessage } from "@shared/utils";
import { minBy } from "es-toolkit";
import fse from "fs-extra";
import pLimit from "p-limit";

import type { KioskDownloader } from "../..";
import type { KioApiClient } from "./kio-api-client";
import type { MegaApiClient } from "./mega-api-client";
import type { DownloadTransferMetrics } from "./metrics";
import type { DownloadRepository } from "./repository";
import type { TransferItApiClient } from "./transfer-it-api-client";
import type {
    DownloadChunkRow,
    DownloadCollectionRow,
    DownloadFileRow,
    SchedulerSettings,
    SegmentDescriptor,
    ZipEntryStoredMeta,
} from "./types";
import type { WorkuploadApiClient } from "./workupload-api-client";

import { toLogUrl } from "../../lib/http";
import { TransferProgressBatcher } from "../transfer-progress-batcher";
import { DirectDownloadRunner } from "./direct-download-runner";
import { DirectHttpClient } from "./direct-http-client";
import { KioskDownloadRunner } from "./kiosk-download-runner";
import { createTransferItSpecFactory, MegaCdnDownloadRunner } from "./mega-cdn-download-runner";
import { getStagingPartPath, PartFileWriter } from "./part-file";
import { GlobalSegmentPool } from "./segment-pool";
import { TransferChunkPool } from "./transfer-chunk-pool";
import { createWorkuploadLogContext, WorkuploadDownloadRunner } from "./workupload-download-runner";
import { openZipFileEntry } from "./zip-index";
import { inflateRawFile, zipDeflateProgressScale } from "./zip-inflate";
import { ZipRangeReader } from "./zip-range-reader";
import {
    buildZipEntrySegmentChunks,
    computeStoredDataOffset,
    supportsZipEntryPoolDownload,
} from "./zip-segment-map";

const CONTROL_PLANE_CONCURRENCY = 4;

function isActiveFileDownloadStatus(status: FileDownloadStatus | undefined) {
    return status === "downloading" || status === "inflating";
}

function parseZipEntryMeta(raw: string | null): ZipEntryStoredMeta {
    if (!raw) {
        throw new Error("Missing zip entry metadata.");
    }
    const parsed = JSON.parse(raw) as ZipEntryStoredMeta;
    if (
        typeof parsed.path !== "string" ||
        typeof parsed.offset !== "number" ||
        typeof parsed.uncompressedSize !== "number" ||
        typeof parsed.archiveSize !== "number"
    ) {
        throw new Error("Invalid zip entry metadata.");
    }
    return parsed;
}

async function* readableStreamToAsyncIterable(
    stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader();
    let finished = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                finished = true;
                return;
            }
            if (value && value.length > 0) {
                yield value;
            }
        }
    } finally {
        // When the consumer stops early (e.g. a disk write fails), cancel the stream so the
        // producer's pending write rejects instead of blocking forever on backpressure.
        if (!finished) {
            await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
    }
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
    }
}

export class DownloadScheduler {
    private readonly activeCollections = new Set<string>();
    private readonly activeFilesByCollection = new Map<string, Set<string>>();
    private readonly fileControllers = new Map<string, AbortController>();
    /**
     * Every started file run, including its afterFileSettled bookkeeping. Tracked apart from
     * activeFilesByCollection, which a file leaves before that bookkeeping finishes, and not keyed
     * by file because a resumed file can start a new run while the old one is still settling.
     */
    private readonly fileRuns = new Set<{ collectionId: string; run: Promise<void> }>();
    private readonly manualCollections = new Set<string>();
    private readonly manualFiles = new Set<string>();
    private readonly suspendedCollections = new Set<string>();
    private readonly progressBatcher: TransferProgressBatcher;
    private readonly segmentPool: GlobalSegmentPool;
    private readonly transferPool: TransferChunkPool;
    private readonly kioskRunner: KioskDownloadRunner;
    private readonly transferRunner: MegaCdnDownloadRunner;
    private readonly megaRunner: MegaCdnDownloadRunner;
    private readonly workuploadRunner: WorkuploadDownloadRunner;
    private readonly directRunner: DirectDownloadRunner;
    private readonly fileStartedAt = new Map<string, number>();
    private readonly collectionStartedAt = new Map<string, number>();
    private readonly collectionTimerStartedAt = new Map<string, number>();
    private lastPreparationCollectionId: string | null = null;
    private isPumping = false;
    private pumpAgain = false;

    public constructor(
        private readonly kd: KioskDownloader,
        api: KioApiClient,
        transferApi: TransferItApiClient,
        megaApi: MegaApiClient,
        workuploadApi: WorkuploadApiClient,
        private readonly repository: DownloadRepository,
        private readonly metrics: DownloadTransferMetrics,
        private readonly emitUpdate: (collectionId?: string) => Promise<void>,
        private readonly emitProgressUpdate: (
            collectionId: string,
            fileIds: Set<string>,
            usageDirty: boolean,
        ) => Promise<void>,
        private readonly onFileFinalized?: (
            collection: DownloadCollectionRow,
            file: DownloadFileRow,
        ) => void,
    ) {
        this.progressBatcher = new TransferProgressBatcher(
            async (collectionId, fileIds, usageDirty) => {
                await this.emitProgressUpdate(collectionId, fileIds, usageDirty);
                const activeFileIds = this.activeFilesByCollection.get(collectionId);
                if (!activeFileIds || activeFileIds.size === 0) {
                    this.progressBatcher.deactivate(collectionId);
                }
            },
            (error) => this.kd.logger.error(error, "DownloadScheduler:emitProgressUpdate"),
        );
        this.segmentPool = new GlobalSegmentPool({
            kd: this.kd,
            api,
            repository: this.repository,
            metrics: this.metrics,
            refreshSegments: (collection, file, staleSegments, signal) =>
                this.kioskRunner.refreshFileSegments(collection, file, staleSegments, signal),
            onChunkSettled: () => {
                this.requestSchedule();
            },
            onProgress: (collectionId, fileId) => {
                this.progressBatcher.mark(collectionId, fileId);
            },
        });
        this.transferPool = new TransferChunkPool({
            kd: this.kd,
            repository: this.repository,
            metrics: this.metrics,
            onChunkSettled: () => {
                this.requestSchedule();
            },
            onProgress: (collectionId, fileId) => {
                this.progressBatcher.mark(collectionId, fileId);
            },
        });
        const runControl = pLimit(CONTROL_PLANE_CONCURRENCY);
        const finalizeFile = (
            collection: DownloadCollectionRow,
            file: DownloadFileRow,
            signal?: AbortSignal,
        ) => this.finalizeFile(collection, file, signal);
        const validateCompletedChunks = (
            collection: DownloadCollectionRow,
            file: DownloadFileRow,
            chunks: DownloadChunkRow[],
        ) => this.validateCompletedChunks(collection, file, chunks);
        const getPartPath = (collection: DownloadCollectionRow, file: DownloadFileRow) =>
            this.getPartPath(collection, file);
        const markProgress = (collectionId: string, fileId: string) =>
            this.progressBatcher.mark(collectionId, fileId);
        this.kioskRunner = new KioskDownloadRunner({
            api,
            repository: this.repository,
            segmentPool: this.segmentPool,
            runControl,
            getPartPath,
            validateCompletedChunks,
            finalizeFile,
            markProgress,
        });
        const megaCdnDeps = {
            kd: this.kd,
            repository: this.repository,
            transferPool: this.transferPool,
            getPartPath,
            validateCompletedChunks,
            finalizeFile,
            markProgress,
        };
        this.transferRunner = new MegaCdnDownloadRunner({
            ...megaCdnDeps,
            specs: createTransferItSpecFactory(transferApi),
        });
        this.megaRunner = new MegaCdnDownloadRunner({
            ...megaCdnDeps,
            specs: { create: (_collection, file) => megaApi.createSpec(file) },
        });
        this.workuploadRunner = new WorkuploadDownloadRunner({
            api: workuploadApi,
            repository: this.repository,
            metrics: this.metrics,
            runControl,
            runPayload: (context, task) =>
                this.kd.service.transfer.requestPool.runPayload(context, task),
            takeBandwidth: (bytes, signal) =>
                this.kd.service.transfer.downloadBandwidth.take(bytes, signal),
            emitUpdate: (collectionId) => this.emitUpdate(collectionId),
            markProgress,
            getPartPath,
            finalizeFile,
        });
        this.directRunner = new DirectDownloadRunner({
            kd: this.kd,
            api: new DirectHttpClient(this.kd),
            repository: this.repository,
            transferPool: this.transferPool,
            runControl,
            getPartPath,
            validateCompletedChunks,
            finalizeFile,
            markProgress,
            emitUpdate: (collectionId) => this.emitUpdate(collectionId),
        });
    }

    public hasActiveTransfers() {
        return this.fileControllers.size > 0;
    }

    public isFileActive(fileId: string) {
        return this.fileControllers.has(fileId);
    }

    public markCollectionProgress(collectionId: string) {
        this.progressBatcher.markCollection(collectionId);
    }

    public getCollectionElapsedMs(collectionId: string) {
        const persistedMs = this.repository.getCollectionElapsedMs(collectionId);
        const timerStartedAt = this.collectionTimerStartedAt.get(collectionId);
        if (timerStartedAt === undefined) {
            return persistedMs;
        }

        return persistedMs + Math.max(0, performance.now() - timerStartedAt);
    }

    public async schedule() {
        if (this.isPumping) {
            this.pumpAgain = true;
            return;
        }

        this.isPumping = true;
        try {
            do {
                this.pumpAgain = false;
                await this.pumpOnce();
            } while (this.pumpAgain);
        } finally {
            this.isPumping = false;
        }
    }

    /** Fire-and-forget schedule(); a failed pump is logged instead of becoming unhandled. */
    public requestSchedule() {
        this.schedule().catch((error: unknown) => {
            logCaughtError(this.kd.logger, "DownloadScheduler:schedule", {}, error);
        });
    }

    public pauseCollection(collectionId: string) {
        this.manualCollections.delete(collectionId);
        for (const fileId of this.activeFilesByCollection.get(collectionId) ?? []) {
            this.segmentPool.cancelSession(fileId);
            this.transferPool.cancelSession(fileId);
            this.fileControllers.get(fileId)?.abort();
            this.metrics.clearFile(fileId);
        }
        this.deactivateCollectionTransfer(collectionId);
        this.clearProviderState(collectionId);
        this.clearCollectionStartTracking(collectionId);
        this.stopCollectionTimer(collectionId);
        this.progressBatcher.deactivate(collectionId);
    }

    public resumeCollection(collectionId: string) {
        this.manualCollections.add(collectionId);
        this.requestSchedule();
    }

    public pauseFile(fileId: string) {
        this.manualFiles.delete(fileId);
        this.segmentPool.cancelSession(fileId);
        this.transferPool.cancelSession(fileId);
        this.fileControllers.get(fileId)?.abort();
        this.metrics.clearFile(fileId);
    }

    public resumeFile(fileId: string) {
        this.manualFiles.add(fileId);
        this.requestSchedule();
    }

    /**
     * Temporarily stops the collection and waits until every active run settles so files on disk
     * can be moved safely, without overwriting persisted pause/error state in the database.
     */
    public async suspendCollection(collectionId: string) {
        this.suspendedCollections.add(collectionId);
        this.manualCollections.delete(collectionId);
        for (const fileId of this.activeFilesByCollection.get(collectionId) ?? []) {
            this.segmentPool.cancelSession(fileId);
            this.transferPool.cancelSession(fileId);
            this.fileControllers.get(fileId)?.abort();
            this.metrics.clearFile(fileId);
            this.clearFileStartTracking(fileId);
        }
        while (true) {
            const runs = [...this.fileRuns]
                .filter((entry) => entry.collectionId === collectionId)
                .map((entry) => entry.run);
            if (runs.length === 0) {
                break;
            }
            await Promise.allSettled(runs);
        }
        this.deactivateCollectionTransfer(collectionId);
        this.clearProviderState(collectionId);
        this.clearCollectionStartTracking(collectionId);
        this.stopCollectionTimer(collectionId);
        this.progressBatcher.deactivate(collectionId);
    }

    public resumeSuspendedCollection(collectionId: string, shouldSchedule: boolean) {
        this.suspendedCollections.delete(collectionId);
        if (shouldSchedule) {
            this.requestSchedule();
        }
    }

    /**
     * Aborts the collection's running files and resolves once their runs have settled, so the
     * caller can delete rows and part files without an aborted run recreating them afterwards.
     */
    public async removeCollection(collectionId: string) {
        // Parked as paused so schedule() does not restart its files while the runs drain.
        this.repository.markCollectionStatus(collectionId, "paused");
        for (const fileId of this.activeFilesByCollection.get(collectionId) ?? []) {
            this.segmentPool.cancelSession(fileId);
            this.transferPool.cancelSession(fileId);
            this.fileControllers.get(fileId)?.abort();
            this.metrics.clearFile(fileId);
            this.clearFileStartTracking(fileId);
        }
        const runs = [...this.fileRuns]
            .filter((entry) => entry.collectionId === collectionId)
            .map((entry) => entry.run);
        for (const fileId of this.manualFiles) {
            if (this.repository.getFile(fileId)?.collectionId === collectionId) {
                this.manualFiles.delete(fileId);
            }
        }
        this.deactivateCollectionTransfer(collectionId);
        this.manualCollections.delete(collectionId);
        this.clearProviderState(collectionId);
        this.clearCollectionStartTracking(collectionId);
        this.stopCollectionTimer(collectionId);
        this.progressBatcher.deactivate(collectionId);
        await Promise.allSettled(runs);
    }

    public destroy() {
        this.progressBatcher.destroy();
        this.kioskRunner.destroy();
        this.transferRunner.destroy();
        this.megaRunner.destroy();
        this.workuploadRunner.destroy();
        this.directRunner.destroy();
        for (const [fileId, controller] of this.fileControllers) {
            this.segmentPool.cancelSession(fileId);
            this.transferPool.cancelSession(fileId);
            controller.abort();
        }
        for (const collectionId of [...this.collectionTimerStartedAt.keys()]) {
            this.stopCollectionTimer(collectionId);
        }
    }

    public async cleanupPartFiles(collection: DownloadCollectionRow, files: DownloadFileRow[]) {
        for (const file of files) {
            const partPath = this.getPartPath(collection, file);
            for (const target of [partPath, getStagingPartPath(partPath)]) {
                try {
                    await fse.remove(target);
                } catch (error) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadScheduler:cleanupPartFiles",
                        { collectionId: collection.id, fileId: file.id, target },
                        error,
                    );
                }
                await PartFileWriter.removeSidecar(target);
            }
        }
    }

    private async pumpOnce() {
        const settings = await this.getSettings();
        const collections = this.repository
            .listRunnableCollections()
            .filter((collection) => !this.suspendedCollections.has(collection.id));
        const maxActiveFileSessions = Math.max(settings.requestPoolSize, collections.length);
        this.segmentPool.resize(settings.requestPoolSize);
        this.transferPool.start(settings.requestPoolSize);

        const exhaustedCollectionIds = new Set<string>();
        while (true) {
            const collection = this.pickCollectionForPreparation(
                collections.filter((candidate) => !exhaustedCollectionIds.has(candidate.id)),
            );
            if (!collection) {
                break;
            }
            // Running files cannot be preempted, so a collection with nothing running may exceed
            // the cap instead of waiting for another collection's long files to finish.
            if (
                this.fileControllers.size >= maxActiveFileSessions &&
                this.activeFilesByCollection.has(collection.id)
            ) {
                break;
            }
            if (!this.tryStartFile(collection, settings)) {
                exhaustedCollectionIds.add(collection.id);
                continue;
            }
            this.lastPreparationCollectionId = collection.id;
            this.ensureCollectionDownloading(collection);
        }

        await this.kd.service.transfer.refreshPowerSaveBlock();
    }

    /** Fewest running files first; ties rotate after the last collection that started a file. */
    private pickCollectionForPreparation(collections: DownloadCollectionRow[]) {
        const previousIndex = collections.findIndex(
            (collection) => collection.id === this.lastPreparationCollectionId,
        );
        return minBy(
            [...collections.slice(previousIndex + 1), ...collections.slice(0, previousIndex + 1)],
            (collection) => this.activeFilesByCollection.get(collection.id)?.size ?? 0,
        );
    }

    private async getSettings(): Promise<SchedulerSettings> {
        return {
            requestPoolSize: await this.kd.setting.get("transfer.requestPoolSize"),
            maxChunkRetries: await this.kd.setting.get("transfer.maxChunkRetries"),
            streamWriteBatchBytes: await this.kd.setting.get("transfer.streamWriteBatchBytes"),
            inflateBufferBytes: await this.kd.setting.get("transfer.inflateBufferBytes"),
        };
    }

    private ensureCollectionDownloading(collection: DownloadCollectionRow) {
        if (collection.status === "downloading") {
            return;
        }
        this.repository.markCollectionStatus(collection.id, "downloading");
    }

    private tryStartFile(collection: DownloadCollectionRow, settings: SchedulerSettings) {
        if (this.suspendedCollections.has(collection.id)) {
            return false;
        }
        const nextFile = this.pickNextFile(collection.id);
        if (!nextFile) {
            return false;
        }

        this.startFile(collection, nextFile, settings);
        return true;
    }

    private pickNextFile(collectionId: string) {
        return this.repository.getNextPendingFile(
            collectionId,
            this.manualFiles,
            this.fileControllers.keys(),
        );
    }

    private getFilePriority(collectionId: string, fileId: string) {
        if (this.manualFiles.has(fileId)) {
            return 0;
        }
        if (this.manualCollections.has(collectionId)) {
            return 1;
        }
        return 2;
    }

    private clearFileStartTracking(fileId: string) {
        this.fileStartedAt.delete(fileId);
    }

    private clearCollectionStartTracking(collectionId: string) {
        this.collectionStartedAt.delete(collectionId);
    }

    private startCollectionTimer(collectionId: string) {
        if (this.collectionTimerStartedAt.has(collectionId)) {
            return;
        }

        this.collectionTimerStartedAt.set(collectionId, performance.now());
    }

    private stopCollectionTimer(collectionId: string) {
        const timerStartedAt = this.collectionTimerStartedAt.get(collectionId);
        if (timerStartedAt === undefined) {
            return;
        }

        this.collectionTimerStartedAt.delete(collectionId);
        this.repository.addCollectionElapsedMs(collectionId, performance.now() - timerStartedAt);
    }

    private startFile(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        settings: SchedulerSettings,
    ) {
        const startedAt = Date.now();
        this.fileStartedAt.set(file.id, startedAt);

        if (!this.collectionStartedAt.has(collection.id)) {
            this.collectionStartedAt.set(collection.id, startedAt);
            this.startCollectionTimer(collection.id);
        }

        const controller = new AbortController();
        this.fileControllers.set(file.id, controller);
        this.activeCollections.add(collection.id);
        this.ensureCollectionDownloading(collection);
        this.progressBatcher.activate(collection.id);

        const activeFiles = this.activeFilesByCollection.get(collection.id) ?? new Set<string>();
        activeFiles.add(file.id);
        this.activeFilesByCollection.set(collection.id, activeFiles);

        const run = this.runFile(collection.id, file.id, settings, controller).finally(() => {
            this.fileControllers.delete(file.id);
            this.clearFileStartTracking(file.id);
            const files = this.activeFilesByCollection.get(collection.id);
            files?.delete(file.id);
            if (!files || files.size === 0) {
                this.activeFilesByCollection.delete(collection.id);
                const keepActive = this.repository.hasPendingFile(
                    collection.id,
                    this.fileControllers.keys(),
                );
                if (!keepActive) {
                    this.activeCollections.delete(collection.id);
                    this.metrics.clearCollection(collection.id);
                    this.clearCollectionStartTracking(collection.id);
                    this.stopCollectionTimer(collection.id);
                }
            }
            return this.afterFileSettled(collection.id, file.id);
        });
        const entry = {
            collectionId: collection.id,
            run: run
                .catch((error: unknown) => {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadScheduler:startFile",
                        { collectionId: collection.id, fileId: file.id },
                        error,
                    );
                })
                .finally(() => {
                    this.fileRuns.delete(entry);
                }),
        };
        this.fileRuns.add(entry);
    }

    private async afterFileSettled(collectionId: string, fileId: string) {
        // Runs detached from startFile, so any failure here must be logged and must not skip the
        // trailing schedule(), or remaining pending files sit idle until an unrelated event.
        try {
            const file = this.repository.getFile(fileId);
            if (
                !file ||
                file.status === "completed" ||
                file.status === "paused" ||
                file.status === "error"
            ) {
                this.manualFiles.delete(fileId);
            }

            const collection = this.repository.getCollection(collectionId);
            if (
                !collection ||
                collection.status === "completed" ||
                collection.status === "paused" ||
                collection.status === "error" ||
                collection.status === "expired"
            ) {
                this.manualCollections.delete(collectionId);
                this.clearProviderState(collectionId);
            }

            this.repository.recomputeCollectionStatus(collectionId);
            const updatedCollection = this.repository.getCollection(collectionId);
            const wasTerminal =
                collection?.status === "completed" ||
                collection?.status === "error" ||
                collection?.status === "expired" ||
                collection?.status === "paused";
            if (
                updatedCollection &&
                (updatedCollection.status === "completed" ||
                    updatedCollection.status === "error" ||
                    updatedCollection.status === "expired" ||
                    updatedCollection.status === "paused")
            ) {
                this.stopCollectionTimer(collectionId);
                this.progressBatcher.deactivate(collectionId);
                if (!wasTerminal) {
                    await this.emitUpdate(collectionId);
                    if (updatedCollection.status === "completed") {
                        await this.kd.service.transfer.maybeShutdownAfterTransfer();
                    }
                }
            } else {
                this.progressBatcher.mark(collectionId, fileId);
                if (
                    updatedCollection?.status === "queued" &&
                    this.activeCollections.has(collectionId)
                ) {
                    this.repository.markCollectionStatus(collectionId, "downloading");
                }
            }
            await this.kd.service.transfer.refreshPowerSaveBlock();
        } catch (error) {
            logCaughtError(
                this.kd.logger,
                "DownloadScheduler:afterFileSettled",
                { collectionId, fileId },
                error,
            );
        } finally {
            this.requestSchedule();
        }
    }

    private async runFile(
        collectionId: string,
        fileId: string,
        settings: SchedulerSettings,
        controller: AbortController,
    ) {
        const signal = controller.signal;
        let collection = this.repository.getCollection(collectionId);
        let file = this.repository.getFile(fileId);
        if (!collection || !file) {
            return;
        }
        const originalFile = file;

        if (this.repository.ensureCollectionNotExpired(collectionId)) {
            this.progressBatcher.deactivate(collectionId);
            await this.emitUpdate(collectionId);
            return;
        }

        const workuploadContext = createWorkuploadLogContext();

        try {
            this.repository.resetRunningChunksForFile(fileId);
            this.repository.markFileStatus(fileId, "downloading");
            this.repository.markCollectionStatus(collectionId, "downloading");
            this.progressBatcher.mark(collectionId, fileId);
            if (collection.provider === "workupload") {
                await this.emitUpdate(collectionId);
            }

            if (file.sourceKind === "zip_entry") {
                if ((collection.provider ?? "kiosk") === "transfer") {
                    throw new Error("ZIP entry downloads are not supported for transfer.it.");
                }
                if (collection.provider === "mega") {
                    throw new Error("ZIP entry downloads are not supported for Mega.");
                }
                if (collection.provider === "direct") {
                    throw new Error("ZIP entry downloads are not supported for direct URLs.");
                }
                await this.runZipEntry(collection, file, settings, controller);
                return;
            }

            if ((collection.provider ?? "kiosk") === "transfer" || collection.provider === "mega") {
                await (
                    collection.provider === "mega" ? this.megaRunner : this.transferRunner
                ).runFile({
                    collection,
                    file,
                    controller,
                    maxChunkRetries: settings.maxChunkRetries,
                    priority: this.getFilePriority(collectionId, fileId),
                    startedAt: this.fileStartedAt.get(fileId) ?? Date.now(),
                    collectionStartedAt: this.collectionStartedAt.get(collectionId) ?? Date.now(),
                });
                return;
            }

            if (collection.provider === "direct") {
                await this.directRunner.runFile({
                    collection,
                    file,
                    controller,
                    maxChunkRetries: settings.maxChunkRetries,
                    priority: this.getFilePriority(collectionId, fileId),
                    startedAt: this.fileStartedAt.get(fileId) ?? Date.now(),
                    collectionStartedAt: this.collectionStartedAt.get(collectionId) ?? Date.now(),
                });
                return;
            }

            if (collection.provider === "workupload") {
                await this.workuploadRunner.runFile({
                    collection,
                    file,
                    controller,
                    maxChunkRetries: settings.maxChunkRetries,
                    streamWriteBatchBytes: settings.streamWriteBatchBytes,
                    logContext: workuploadContext,
                });
                return;
            }

            await this.kioskRunner.runFile({
                collection,
                file,
                controller,
                maxChunkRetries: settings.maxChunkRetries,
                streamWriteBatchBytes: settings.streamWriteBatchBytes,
                priority: this.getFilePriority(collectionId, fileId),
                startedAt: this.fileStartedAt.get(fileId) ?? Date.now(),
                collectionStartedAt: this.collectionStartedAt.get(collectionId) ?? Date.now(),
            });
        } catch (error) {
            this.repository.resetRunningChunksForFile(fileId);
            const currentFile = this.repository.getFile(fileId);

            if ((error instanceof DOMException && error.name === "AbortError") || signal.aborted) {
                if (!this.repository.hasErroredChunk(fileId)) {
                    if (isActiveFileDownloadStatus(currentFile?.status)) {
                        this.repository.markFileStatus(fileId, "pending");
                    }
                }
                return;
            }

            const message = toErrorMessage(error);
            if (currentFile) {
                this.repository.markFileStatus(fileId, "error", message);
                this.progressBatcher.mark(collectionId, fileId);
            }
            this.kd.logger.error(
                {
                    collectionId,
                    fileId,
                    provider: collection?.provider,
                    shareId: collection?.shareId,
                    remoteId: currentFile?.remoteId,
                    filePath: currentFile?.path,
                    ...(collection?.provider === "workupload"
                        ? {
                              sourceUrl: collection.sourceUrl,
                              partPath: this.getPartPath(collection, originalFile),
                              finalPath: this.getFinalPath(collection, originalFile),
                              stage: workuploadContext.stage,
                              retryCount: workuploadContext.retryCount,
                              rangeSupported: workuploadContext.rangeSupported,
                              cleanupState: workuploadContext.cleanupState,
                          }
                        : collection?.provider === "direct"
                          ? {
                                stage: "download" as const,
                                sourceUrl: toLogUrl(collection.sourceUrl),
                                partPath: this.getPartPath(collection, originalFile),
                                requestHeaderNames: collection.requestHeadersJson
                                    ? Object.keys(JSON.parse(collection.requestHeadersJson))
                                    : [],
                            }
                          : { stage: "download" as const }),
                    message,
                },
                "DownloadService:runFile",
            );
            this.kd.logger.error(error, "DownloadService:runFile");
        } finally {
            this.metrics.clearFile(fileId);
        }
    }

    private async runZipEntry(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        settings: SchedulerSettings,
        controller: AbortController,
    ) {
        const signal = controller.signal;
        let meta = parseZipEntryMeta(file.zipEntryJson);
        const partPath = this.getPartPath(collection, file);
        const stagingPath = getStagingPartPath(partPath);

        if (file.size === 0) {
            await this.finalizeFile(collection, file);
            return;
        }

        if (!supportsZipEntryPoolDownload(meta)) {
            this.requestSchedule();
            await this.runZipEntryWithZipJs(collection, file, meta, settings, controller);
            return;
        }

        let partWriter: PartFileWriter | null = null;
        let removeStaging = false;

        try {
            const segments = await this.kioskRunner.getFileSegments(collection, file, signal);

            meta = await this.ensureZipEntryDataOffset(collection, file, meta, segments, signal);
            file = this.repository.getFile(file.id) ?? file;

            const spans = buildZipEntrySegmentChunks(
                meta.dataOffset!,
                meta.compressedSize,
                collection.segmentSize,
                meta.archiveSize,
            );
            if (spans.length === 0) {
                throw new Error("ZIP entry payload maps to zero segment chunks.");
            }

            await this.ensureZipEntryChunkLayout(file, spans, partPath, stagingPath);
            file = this.repository.getFile(file.id) ?? file;

            const isDeflate = meta.compressionMethod === 8;
            const downloadPartPath = isDeflate ? stagingPath : partPath;
            const downloadPartSize = isDeflate ? meta.compressedSize : meta.uncompressedSize;

            let chunks = this.repository.listChunks(file.id);
            await this.validateCompletedChunksAt(downloadPartPath, chunks);
            if (isDeflate) {
                const scale = zipDeflateProgressScale(meta.compressedSize, meta.uncompressedSize);
                this.repository.syncScaledDownloadedBytes(
                    file.id,
                    scale.sourceTotal,
                    scale.displayTotal,
                );
            } else {
                this.repository.syncFileDownloadedBytes(file.id);
            }

            chunks = this.repository.listChunks(file.id);
            if (this.areChunksComplete(chunks)) {
                if (isDeflate) {
                    await this.inflateZipEntryStaging(
                        collection,
                        file,
                        meta,
                        stagingPath,
                        partPath,
                        signal,
                        settings.inflateBufferBytes,
                    );
                }
                await this.finalizeFile(collection, file);
                removeStaging = true;
                return;
            }

            const pendingChunks = chunks.filter(
                (chunk) => chunk.status === "pending" || chunk.status === "error",
            );
            const ranges = new Map(
                spans.map((span) => [
                    span.chunkIndex,
                    {
                        segmentIndex: span.segmentIndex,
                        localStart: span.localStart,
                        localEnd: span.localEnd,
                    },
                ]),
            );

            partWriter = new PartFileWriter(downloadPartPath);
            await partWriter.open(downloadPartSize, chunks.length);

            const outcome = await this.segmentPool.register({
                collection,
                file,
                segments,
                partWriter,
                controller,
                maxChunkRetries: settings.maxChunkRetries,
                streamWriteBatchBytes: settings.streamWriteBatchBytes,
                priority: this.getFilePriority(collection.id, file.id),
                chunks: pendingChunks,
                startedAt: this.fileStartedAt.get(file.id) ?? Date.now(),
                collectionStartedAt: this.collectionStartedAt.get(collection.id) ?? Date.now(),
                mode: "byte-range",
                ranges,
                progressScale: isDeflate
                    ? zipDeflateProgressScale(meta.compressedSize, meta.uncompressedSize)
                    : undefined,
            });

            if (outcome === "paused") {
                if (!this.repository.hasErroredChunk(file.id)) {
                    const currentFile = this.repository.getFile(file.id);
                    if (isActiveFileDownloadStatus(currentFile?.status)) {
                        this.repository.markFileStatus(file.id, "pending");
                        this.progressBatcher.mark(collection.id, file.id);
                    }
                }
                return;
            }

            if (outcome === "failed") {
                return;
            }

            if (!this.areChunksComplete(this.repository.listChunks(file.id))) {
                return;
            }

            if (isDeflate) {
                await this.inflateZipEntryStaging(
                    collection,
                    file,
                    meta,
                    stagingPath,
                    partPath,
                    signal,
                    settings.inflateBufferBytes,
                );
            }
            await this.finalizeFile(collection, file);
            removeStaging = true;
        } catch (error) {
            this.repository.resetRunningChunksForFile(file.id);
            const currentFile = this.repository.getFile(file.id);

            if ((error instanceof DOMException && error.name === "AbortError") || signal.aborted) {
                // Drop partial inflate output; keep staging + completed compressed chunks for resume.
                if (meta.compressionMethod === 8) {
                    await fse.remove(partPath).catch(() => undefined);
                    await PartFileWriter.removeSidecar(partPath);
                }
                if (!this.repository.hasErroredChunk(file.id)) {
                    if (isActiveFileDownloadStatus(currentFile?.status)) {
                        this.repository.markFileStatus(file.id, "pending");
                    }
                }
                return;
            }

            const message = toErrorMessage(error);
            if (currentFile) {
                this.repository.markFileStatus(file.id, "error", message);
                this.progressBatcher.mark(collection.id, file.id);
            }
            logCaughtError(
                this.kd.logger,
                "DownloadScheduler:runZipEntry",
                {
                    collectionId: collection.id,
                    fileId: file.id,
                    path: file.path,
                    entryPath: meta.path,
                    compressionMethod: meta.compressionMethod,
                    partPath,
                },
                error,
            );
        } finally {
            await partWriter?.close();
            if (removeStaging) {
                await this.cleanupZipEntryStaging(partPath);
            }
            this.metrics.clearFile(file.id);
            this.progressBatcher.mark(collection.id, file.id);
        }
    }

    private async runZipEntryWithZipJs(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        meta: ZipEntryStoredMeta,
        settings: SchedulerSettings,
        controller: AbortController,
    ) {
        const signal = controller.signal;
        const chunk = this.repository.listChunks(file.id)[0];
        if (!chunk) {
            throw new Error("Missing zip entry chunk descriptor.");
        }

        const partPath = this.getPartPath(collection, file);
        const chunkRange = { chunkIndex: 0, offset: 0, size: file.size };
        if (await PartFileWriter.isChunkValid(partPath, chunkRange)) {
            if (chunk.status !== "completed") {
                this.repository.markChunkCompleted(chunk, file.size);
                this.repository.syncFileDownloadedBytes(file.id);
            }
            await this.finalizeFile(collection, file);
            return;
        }

        await fse.remove(partPath);
        await PartFileWriter.removeSidecar(partPath);
        this.repository.markChunkPending(file.id, 0);
        this.repository.syncFileDownloadedBytes(file.id);

        this.repository.markChunkDownloading(chunk);
        this.metrics.registerFile(collection.id, file.id, 0);

        const partWriter = new PartFileWriter(partPath);
        await partWriter.open(file.size, 1);

        try {
            const segments = await this.kioskRunner.getFileSegments(collection, file, signal);
            const opened = await openZipFileEntry({
                kd: this.kd,
                collectionId: collection.id,
                segments,
                segmentSize: collection.segmentSize,
                fileSize: meta.archiveSize,
                entryPath: meta.path,
                zipPassword: meta.password,
                signal,
                refreshSegments: async (staleSegments, refreshSignal) => {
                    const freshSegments = await this.kioskRunner.refreshFileSegments(
                        collection,
                        file,
                        staleSegments,
                        refreshSignal,
                    );
                    this.kd.logger.warn(
                        {
                            channel: "segment-download",
                            provider: "kiosk",
                            reason: "segment-credential-refresh",
                            collectionId: collection.id,
                            fileId: file.id,
                            filePath: file.path,
                            entryPath: meta.path,
                            stage: "zip-entry-download",
                        },
                        "DownloadService:runZipEntry",
                    );
                    return freshSegments;
                },
            });
            try {
                // zip.js writes into one end while the part writer drains the other; if either
                // side fails, the other must be errored too or it waits forever on the stream.
                let streamController: TransformStreamDefaultController<Uint8Array> | undefined;
                const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
                    start: (controller) => {
                        streamController = controller;
                    },
                });
                const entryFailure = opened.entry
                    .getData(writable, { password: meta.password, signal })
                    .then(
                        () => null,
                        (error: unknown) => {
                            streamController?.error(error);
                            return { error };
                        },
                    );
                const bytes = await partWriter
                    .writeChunkFromStream(
                        0,
                        0,
                        readableStreamToAsyncIterable(readable),
                        meta.uncompressedSize,
                        settings.streamWriteBatchBytes,
                        {
                            onTransferProgress: (transferredBytes) => {
                                this.metrics.setChunkTransferProgress(file.id, 0, transferredBytes);
                                this.progressBatcher.mark(collection.id, file.id);
                            },
                            onWriteProgress: (writtenBytes) => {
                                this.metrics.setChunkWriteProgress(file.id, 0, writtenBytes);
                                this.progressBatcher.mark(collection.id, file.id);
                            },
                        },
                    )
                    .catch(async (error: unknown) => {
                        streamController?.error(error);
                        await entryFailure;
                        throw error;
                    });
                const failure = await entryFailure;
                if (failure) {
                    throw failure.error;
                }

                if (signal.aborted) {
                    this.repository.markChunkPending(file.id, 0);
                    this.repository.markFileStatus(file.id, "pending");
                    return;
                }

                this.repository.markChunkCompleted(chunk, bytes);
                this.repository.syncFileDownloadedBytes(file.id);
                const updated = this.repository.getFile(file.id);
                if (updated) {
                    this.metrics.clearChunk(file.id, 0, updated.downloadedBytes);
                }
                await this.finalizeFile(collection, file);
            } finally {
                await opened.zipReader.close();
            }
        } catch (error) {
            if ((error instanceof DOMException && error.name === "AbortError") || signal.aborted) {
                this.repository.markChunkPending(file.id, 0);
                if (isActiveFileDownloadStatus(this.repository.getFile(file.id)?.status)) {
                    this.repository.markFileStatus(file.id, "pending");
                }
                return;
            }
            const message = toErrorMessage(error);
            this.repository.markChunkError(chunk, message);
            this.repository.markFileStatus(file.id, "error", message);
            this.progressBatcher.mark(collection.id, file.id);
            logCaughtError(
                this.kd.logger,
                "DownloadScheduler:runZipEntryWithZipJs",
                {
                    collectionId: collection.id,
                    fileId: file.id,
                    path: file.path,
                    entryPath: meta.path,
                    partPath,
                },
                error,
            );
        } finally {
            await partWriter.close();
            this.metrics.clearFile(file.id);
            this.progressBatcher.mark(collection.id, file.id);
        }
    }

    private async ensureZipEntryDataOffset(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        meta: ZipEntryStoredMeta,
        segments: SegmentDescriptor[],
        signal: AbortSignal,
    ) {
        if (typeof meta.dataOffset === "number" && meta.dataOffset >= 0) {
            return meta;
        }

        const rangeReader = new ZipRangeReader({
            kd: this.kd,
            collectionId: collection.id,
            segments,
            segmentSize: collection.segmentSize,
            fileSize: meta.archiveSize,
            signal,
        });
        const headerFields = await rangeReader.readUint8Array(meta.offset + 26, 4);
        const dataOffset = computeStoredDataOffset(meta.offset, headerFields);
        const updated = { ...meta, dataOffset };
        this.repository.updateZipEntryJson(file.id, updated);
        return updated;
    }

    private async ensureZipEntryChunkLayout(
        file: DownloadFileRow,
        spans: ReturnType<typeof buildZipEntrySegmentChunks>,
        partPath: string,
        stagingPath: string,
    ) {
        const existing = this.repository.listChunks(file.id);
        const layoutMatches =
            existing.length === spans.length &&
            spans.every((span, index) => {
                const chunk = existing[index];
                return (
                    chunk &&
                    chunk.chunkIndex === span.chunkIndex &&
                    chunk.offset === span.offset &&
                    chunk.size === span.size
                );
            });

        if (layoutMatches) {
            return;
        }

        this.repository.deleteAllChunksForFile(file.id);
        await fse.remove(partPath).catch(() => undefined);
        await PartFileWriter.removeSidecar(partPath);
        await fse.remove(stagingPath).catch(() => undefined);
        await PartFileWriter.removeSidecar(stagingPath);
        this.repository.syncFileDownloadedBytes(file.id);
    }

    private async inflateZipEntryStaging(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        meta: ZipEntryStoredMeta,
        stagingPath: string,
        partPath: string,
        signal: AbortSignal,
        inflateBufferBytes: number,
    ) {
        // Hold UI near 100% while inflating; reserve the final byte until completeFile.
        const almostDone = Math.max(0, meta.uncompressedSize - 1);
        this.repository.markFileStatus(file.id, "inflating");
        this.repository.recomputeCollectionStatus(collection.id);
        this.metrics.registerFile(collection.id, file.id, almostDone);
        this.repository.setFileDownloadedBytes(file.id, almostDone);
        this.progressBatcher.mark(collection.id, file.id);

        try {
            await inflateRawFile(
                stagingPath,
                partPath,
                meta.uncompressedSize,
                inflateBufferBytes,
                signal,
            );
        } catch (error) {
            await fse.remove(partPath).catch(() => undefined);
            await PartFileWriter.removeSidecar(partPath);
            throw error;
        }

        this.repository.setFileDownloadedBytes(file.id, almostDone);
        this.progressBatcher.mark(collection.id, file.id);
    }

    private deactivateCollectionTransfer(collectionId: string) {
        this.activeCollections.delete(collectionId);
        this.activeFilesByCollection.delete(collectionId);
        this.metrics.clearCollection(collectionId);
    }

    private clearProviderState(collectionId: string) {
        this.kioskRunner.clearCollection(collectionId);
        this.transferRunner.clearCollection(collectionId);
        this.megaRunner.clearCollection(collectionId);
        this.workuploadRunner.clearCollection(collectionId);
        this.directRunner.clearCollection(collectionId);
    }

    private async validateCompletedChunks(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        chunks: DownloadChunkRow[],
    ) {
        await this.validateCompletedChunksAt(this.getPartPath(collection, file), chunks);
    }

    private async validateCompletedChunksAt(partPath: string, chunks: DownloadChunkRow[]) {
        const resumableChunks = chunks.filter(
            (chunk) => chunk.status === "completed" || chunk.downloadedBytes > 0,
        );
        if (resumableChunks.length === 0) {
            return;
        }

        const partStat = await fse.stat(partPath).catch((error: unknown) => {
            if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
                return null;
            }
            throw error;
        });
        for (const chunk of resumableChunks) {
            // downloadedBytes tracks fully written contiguous batches within this chunk;
            // file length only detects a missing or truncated saved prefix.
            const isValid =
                partStat !== null &&
                (chunk.status === "completed"
                    ? await PartFileWriter.isChunkValid(partPath, chunk)
                    : partStat.size >=
                      chunk.offset + Math.min(chunk.size, Math.floor(chunk.downloadedBytes)));
            if (!isValid) {
                this.repository.resetChunkPartial(chunk.fileId, chunk.chunkIndex);
            }
        }
    }

    private areChunksComplete(chunks: DownloadChunkRow[]) {
        return chunks.length > 0 && chunks.every((chunk) => chunk.status === "completed");
    }

    private async finalizeFile(
        collection: DownloadCollectionRow,
        file: DownloadFileRow,
        signal?: AbortSignal,
    ) {
        const partPath = this.getPartPath(collection, file);
        const finalPath = this.getFinalPath(collection, file);

        await fse.ensureDir(path.dirname(finalPath));
        if (signal) {
            await PartFileWriter.removeSidecar(partPath);
        }
        throwIfAborted(signal);

        if (file.size === 0) {
            await writeEmptyFile(finalPath);
        } else {
            const stat = await fse.stat(partPath);
            if (stat.size < file.size) {
                throw new Error(
                    `Part file is incomplete: expected ${file.size}B, got ${stat.size}B.`,
                );
            }
            throwIfAborted(signal);
            await moveFileOverwrite(partPath, finalPath);
        }

        if (!signal) {
            await PartFileWriter.removeSidecar(partPath);
        }

        // Mark complete before slow staging cleanup so the UI does not sit at 100%.
        this.repository.completeFile(file.id);
        this.progressBatcher.mark(collection.id, file.id);
        this.onFileFinalized?.(collection, file);
    }

    private async cleanupZipEntryStaging(partPath: string) {
        const stagingPath = getStagingPartPath(partPath);
        await fse.remove(stagingPath).catch(() => undefined);
        await PartFileWriter.removeSidecar(stagingPath);
    }

    private getPartPath(collection: DownloadCollectionRow, file: DownloadFileRow) {
        return `${this.getFinalPath(collection, file)}.part`;
    }

    private getFinalPath(collection: DownloadCollectionRow, file: DownloadFileRow) {
        return path.join(
            collection.savePath,
            this.kd.lib.fs.getSafeRelativePath(file.path, {
                asciiFilenames: collection.asciiFilenames === 1,
            }),
        );
    }
}
