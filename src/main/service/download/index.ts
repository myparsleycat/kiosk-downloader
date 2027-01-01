import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import {
    listFilesRecursive,
    moveFileOverwrite,
    pathExists,
    removeTree,
    statOrNull,
} from "@main/lib/asar-safe-fs";
import { shouldCreateCollectionSubfolder } from "@shared/collection-path";
import { buildDirTreeFromFiles } from "@shared/dir-tree";
import {
    SAVE_PATH_STOP_CONFIRMATION_REQUIRED,
    isCollectionInvalidPasswordError,
    isCollectionPasswordRequiredError,
    isExtendedShareInvalidPasswordError,
    isExtendedSharePasswordRequiredError,
    isZipInvalidPasswordError,
    isZipPasswordRequiredError,
} from "@shared/download-errors";
import { getAutoResumeTime } from "@shared/pause-reason";
import type { TransferProviderRequestId } from "@shared/settings";
import {
    buildShareUrl,
    buildWorkuploadUrl,
    tryParseDownloadUrl,
    uuidBytesToShareId,
} from "@shared/share-url";
import { applyRenamesToTree, toDisplayPath, validateNodeName } from "@shared/tree-rename";
import {
    DOWNLOAD_PREPARE_CONCURRENCY,
    type ChangeSavePathOptions,
    type Collection,
    type DirectRequestHeaders,
    type CreateDownloadPayload,
    type DownloadItem,
    type DownloadPauseReason,
    type DownloadProvider,
    type FileProgress,
    type ListZipEntriesPayload,
    type ListZipEntriesResult,
    type LoadCollectionPayload,
    type PrepareDownloadPayload,
    type PrepareDownloadResult,
    type ResumePayload,
    type ZipNode,
} from "@shared/types";
import { normalizePath, toErrorMessage } from "@shared/utils";
import { findZipNodeById, isZipExtractMode, listZipNodes, setZipEntries } from "@shared/zip-tree";
import { shell } from "electron";
import { groupBy } from "es-toolkit";
import fse from "fs-extra";
import originalFs from "original-fs";
import pLimit from "p-limit";

import type { KioskDownloader } from "../..";
import type { MegaQuotaExceededError } from "../mega/mega-api";
import type {
    DownloadBundleRow,
    DownloadCollectionRow,
    DownloadFileRow,
    LoadedCollection,
    LoadedDirectCollection,
    LoadedKioskCollection,
    LoadedWorkuploadCollection,
} from "./types";

import { toLogUrl } from "../../lib/http";
import { logCaughtError, withLoggedError } from "../../lib/logged-error";
import {
    decodeExtendedShare,
    decodeExtendedShareFile,
    EXTENDED_SHARE_PREFIX,
    isExtendedShareFile,
    KDS_HEADER_SIZE,
    MAX_EXTENDED_SHARE_ENCODED_BYTES,
    type ExtendedSharePayload,
} from "../extended-share";
import { toOsProgressTransfer } from "../os-progress-bar";
import { TransferItemPublisher } from "../transfer-item-publisher";
import { showOpenDialog, showSaveDialog } from "../util";
import { BundleReassemblyCoordinator } from "./bundle-reassembly-coordinator";
import { DirectHttpClient } from "./direct-http-client";
import { reassembleExtendedFile } from "./extended-reassembly";
import { KioApiClient } from "./kio-api-client";
import { MegaApiClient } from "./mega-api-client";
import { DownloadTransferMetrics } from "./metrics";
import { PartFileWriter, getBundleTempDirName, getStagingPartPath } from "./part-file";
import {
    RelocationMoveError,
    RelocationPathRegistry,
    assertNoTargetCollisions,
    checkDirectTargetFolderConflict,
    createNormalizedPathClaim,
    executeRelocationMoves,
    getAllFileTargetPaths,
    getBundleSplitTargetPaths,
    getUnfinishedArtifactPaths,
    isDirectTargetFileConflict,
    isSameOrInside,
    isSamePath,
    normalizeComparablePath,
    planRelocationMove,
    resolveClaimDirectory,
    validateTargetDirectory,
    verifyRestoredFiles,
    type DirectTargetConflict,
    type NormalizedPathClaim,
    type RelocationPlan,
} from "./relocate";
import {
    DownloadRepository,
    RELOCATION_RECOVERY_REQUIRED,
    isUnderFolderPath,
    listSelectedDownloadPaths,
    parsePauseReason,
} from "./repository";
import { DownloadScheduler } from "./scheduler";
import {
    MAX_DOWNLOAD_TRANSFER_COMPRESSED_BYTES,
    decodeDownloadTransfer,
    encodeDownloadTransfer,
} from "./transfer-format";
import { TransferItApiClient } from "./transfer-it-api-client";
import { readRangeSupported } from "./types";
import { WorkuploadApiClient } from "./workupload-api-client";
import { uniquifyWorkuploadTree } from "./workupload-filenames";
import { indexZipFromSegments } from "./zip-index";

const KDX_FILTERS = [{ name: "Kiosk Download Transfer", extensions: ["kdx"] }];
const KDS_FILTERS = [{ name: "Kiosk Extended Share", extensions: ["kds"] }];
const MAX_SHARE_FILE_BYTES = KDS_HEADER_SIZE + MAX_EXTENDED_SHARE_ENCODED_BYTES;
type LoadedExtendedCollection = {
    collection: Collection;
    sources: LoadedKioskCollection[];
    manifest: ExtendedSharePayload;
};

// The app's new-download view discards all of its drafts at once; drafts prepared for the browser
// extension popover live in their own scope so those discards cannot invalidate them.
export type DraftScope = "app" | "extension";
const DRAFT_SCOPES: readonly DraftScope[] = ["app", "extension"];
// Popovers can close without discarding (tab closed, page navigated), so cap what they leave behind.
const MAX_EXTENSION_DRAFTS = 20;

type PreparedDownloadDraft = {
    id: string;
    sourceInput: string;
    password?: string;
    asciiFilenames: boolean;
    correlationId: string;
    scope: DraftScope;
    savePath?: string;
    loaded: LoadedCollection | LoadedExtendedCollection;
};

const MAX_DIRECT_HEADER_VALUE_LENGTH = 8 * 1024;

type StoredExtendedManifest = {
    renames: Record<string, string>;
    selectedPaths?: string[];
    splitFiles: Array<{
        path: string;
        size: number;
        sha256?: string;
        pieces: Array<{
            sourceIndex: number;
            remoteFileId: string;
            offset: number;
            length: number;
            remoteOffset?: number;
        }>;
    }>;
};

type PendingRelocation = {
    plan: RelocationPlan;
    message: string;
    busy: boolean;
};

export class DownloadService {
    private readonly api: KioApiClient;
    private readonly transferApi: TransferItApiClient;
    private readonly megaApi: MegaApiClient;
    private megaQuotaResumeTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly workuploadApi: WorkuploadApiClient;
    private readonly directApi: DirectHttpClient;
    private readonly repository: DownloadRepository;
    private readonly metrics = new DownloadTransferMetrics();
    private readonly scheduler: DownloadScheduler;
    private readonly preparedDrafts = new Map<string, PreparedDownloadDraft>();
    private readonly prepareControllers = new Map<
        string,
        { controller: AbortController; scope: DraftScope }
    >();
    private readonly prepareLimit = pLimit(DOWNLOAD_PREPARE_CONCURRENCY);
    private readonly prepareEpochs: Record<DraftScope, number> = { app: 0, extension: 0 };
    private readonly reassemblyCoordinators = new Map<string, BundleReassemblyCoordinator>();
    private readonly bundleFinalizations = new Map<string, Promise<void>>();
    private readonly relocatingIds = new Set<string>();
    private readonly relocationEventSuppressedIds = new Set<string>();
    private readonly relocationPaths = new RelocationPathRegistry();
    private readonly pendingRelocations = new Map<string, PendingRelocation>();
    private unsubscribeRequestPoolUsage?: () => void;
    private readonly publisher = new TransferItemPublisher<DownloadItem>((change) =>
        this.kd.ipc.sendToMainWindow("download:changed", change),
    );

    public constructor(private readonly kd: KioskDownloader) {
        this.api = new KioApiClient(kd);
        this.transferApi = new TransferItApiClient(kd);
        this.megaApi = new MegaApiClient(kd, {
            onQuotaExceeded: (error) => this.pauseMegaCollectionsForQuota(error),
        });
        this.workuploadApi = new WorkuploadApiClient(kd);
        this.directApi = new DirectHttpClient(kd);
        this.repository = new DownloadRepository(kd);
        this.scheduler = new DownloadScheduler(
            kd,
            this.api,
            this.transferApi,
            this.megaApi,
            this.workuploadApi,
            this.repository,
            this.metrics,
            async (id) => {
                if (id) await this.handleCollectionUpdate(id);
                else await this.emitUpdate();
            },
            async (id, fileIds, usageDirty) => {
                await this.emitProgressUpdate(id, fileIds, usageDirty);
            },
            (collection, file) => {
                this.handleFileFinalized(collection, file);
            },
        );
    }

    public bindRequestPoolUsage() {
        this.unsubscribeRequestPoolUsage = this.kd.service.transfer.onRequestPoolUsageChange(
            (change) => {
                if (change.direction !== "download") {
                    return;
                }
                this.scheduler.markCollectionProgress(change.collectionId);
            },
        );
    }

    public registerStartupTasks() {
        this.kd.service.startupCleanup.register({
            name: "orphan-part-files",
            run: async () => {
                await this.restorePendingRelocations();
                await this.cleanupOrphanPartFiles();
            },
        });
    }

    public async restoreStartupState() {
        await this.restorePendingRelocations();
        const mode = await this.kd.setting.get("transfer.startupResumeMode");
        this.repository.restoreStartupState(mode);
        await this.resetNonResumableStartupState();
        this.repository.syncExpiredCollections();
        await this.emitUpdate();
        for (const bundle of this.repository.listBundles()) {
            if (
                this.pendingRelocations.has(bundle.id) ||
                bundle.error?.startsWith(RELOCATION_RECOVERY_REQUIRED)
            ) {
                continue;
            }
            const collections = this.repository.listBundleCollections(bundle.id);
            if (
                bundle.status !== "completed" &&
                collections.length > 0 &&
                collections.every((collection) => collection.status === "completed")
            ) {
                await this.finalizeDownloadBundle(bundle.id);
            } else if (bundle.status !== "completed" && bundle.status !== "error") {
                this.restoreReassemblyCoordinator(bundle.id);
            }
        }
        await this.emitUpdate();
        if (mode === "auto") {
            this.scheduler.requestSchedule();
        }
        await this.scheduleMegaQuotaResume();
    }

    public hasActiveTransfers() {
        return this.scheduler.hasActiveTransfers();
    }

    public refreshRequestScheduling() {
        this.scheduler.requestSchedule();
    }

    private async resetNonResumableStartupState() {
        for (const item of this.repository.listItems()) {
            const provider = item.collection.provider;
            if (
                (provider !== "workupload" && provider !== "direct") ||
                this.pendingRelocations.has(item.id) ||
                item.error?.startsWith(RELOCATION_RECOVERY_REQUIRED)
            ) {
                continue;
            }
            const collection = this.repository.getCollection(item.id);
            if (!collection) {
                continue;
            }
            const files = this.repository
                .listFiles(item.id)
                .filter(
                    (file) =>
                        file.status !== "completed" &&
                        readRangeSupported(provider, file.sourceMetaJson) !== true,
                );
            if (files.length === 0) {
                continue;
            }
            await this.scheduler.cleanupPartFiles(collection, files);
            for (const file of files) {
                this.repository.resetFileProgress(file.id);
            }
        }
    }

    public listOsProgressTransfers() {
        const grouped = Map.groupBy(
            this.repository.listOsProgressRows(),
            (row) => row.bundleId ?? row.id,
        );
        return [...grouped.values()].map((rows) =>
            toOsProgressTransfer({
                status: rows.some((row) => row.status === "downloading")
                    ? "downloading"
                    : rows.some((row) => row.status === "error")
                      ? "error"
                      : (rows.find((row) => row.status !== "completed")?.status ?? "completed"),
                transferredBytes: rows.reduce(
                    (sum, row) =>
                        sum +
                        Number(row.transferredBytes) +
                        this.metrics.getCollectionSnapshot(row.id).activeTransferredBytes,
                    0,
                ),
                totalBytes: rows.reduce((sum, row) => sum + Number(row.totalBytes), 0),
            }),
        );
    }

    public destroy() {
        if (this.megaQuotaResumeTimer) {
            clearTimeout(this.megaQuotaResumeTimer);
            this.megaQuotaResumeTimer = null;
        }
        this.abortPrepares();
        this.preparedDrafts.clear();
        this.unsubscribeRequestPoolUsage?.();
        this.scheduler.destroy();
    }

    // Direct links often resolve to the same name ("download", "get.php"). Pick a free
    // name the way browsers do so downloads never share final or temporary files.
    private async claimDirectTarget(
        loaded: LoadedDirectCollection,
        savePath: string,
        asciiFilenames: boolean,
        selectedPaths: string[],
    ) {
        const entry = loaded.collection.tree.entries[0];
        if (entry?.kind !== "file") {
            return { loaded, selectedPaths, releaseReservation: () => undefined };
        }
        const toFinalPath = (name: string, ascii: boolean, base = savePath) =>
            path.join(base, this.kd.lib.fs.getSafeRelativePath(name, { asciiFilenames: ascii }));
        const originalName = entry.node.name;
        const initialFinalPath = toFinalPath(originalName, asciiFilenames);
        const targetDir = path.dirname(initialFinalPath);
        const claimOwnerId = `create-direct:${randomUUID()}`;
        const releaseReservation = () => {
            this.relocationPaths.release(claimOwnerId);
        };
        const throwOnDirectFolderConflict = (conflict: DirectTargetConflict) => {
            if (conflict === "blocked-exclusive-dir") {
                throw new Error("다른 다운로드의 임시 작업 폴더 내부에는 저장할 수 없습니다.");
            }
            if (conflict === "blocked-ancestor-file") {
                throw new Error("선택한 폴더가 다른 다운로드의 파일 경로와 겹칩니다.");
            }
        };
        const checkReservationConflict = (candidatePath: string) => {
            const conflict = this.relocationPaths.checkDirectTargetConflict(
                candidatePath,
                savePath,
            );
            throwOnDirectFolderConflict(conflict);
            return conflict === "renameable";
        };
        const loadOccupiedClaim = () => {
            const version = this.repository.getPathOwnershipVersion();
            const claim = this.collectPersistedPathClaim({ includeUnselected: true });
            throwOnDirectFolderConflict(
                checkDirectTargetFolderConflict(targetDir, savePath, claim),
            );
            return { version, claim };
        };

        const extension = path.extname(originalName);
        const stem = originalName.slice(0, originalName.length - extension.length);
        let occupied = loadOccupiedClaim();
        try {
            checkReservationConflict(initialFinalPath);
            for (let attempt = 0; ; attempt += 1) {
                if (this.repository.getPathOwnershipVersion() !== occupied.version) {
                    occupied = loadOccupiedClaim();
                }
                const name = attempt === 0 ? originalName : `${stem} (${attempt})${extension}`;
                const candidateTargets = getAllFileTargetPaths(toFinalPath(name, asciiFilenames));
                let collision = false;
                for (const targetPath of candidateTargets) {
                    if (
                        isDirectTargetFileConflict(targetPath, occupied.claim) ||
                        checkReservationConflict(targetPath)
                    ) {
                        collision = true;
                        break;
                    }
                }
                if (collision) {
                    continue;
                }

                // Hold the reservation across async pathExists checks and through insertDownload so
                // concurrent relocations or direct creates cannot claim the same targets mid-check.
                this.relocationPaths.reserve(
                    claimOwnerId,
                    { savePaths: [savePath], files: candidateTargets },
                    createNormalizedPathClaim(),
                    savePath,
                );
                for (const targetPath of candidateTargets) {
                    if (await pathExists(targetPath)) {
                        collision = true;
                        break;
                    }
                }
                if (collision) {
                    releaseReservation();
                    continue;
                }
                if (this.repository.getPathOwnershipVersion() !== occupied.version) {
                    occupied = loadOccupiedClaim();
                    if (
                        candidateTargets.some((targetPath) =>
                            isDirectTargetFileConflict(targetPath, occupied.claim),
                        )
                    ) {
                        releaseReservation();
                        continue;
                    }
                }

                if (attempt === 0) {
                    return { loaded, selectedPaths, releaseReservation };
                }
                return {
                    loaded: {
                        ...loaded,
                        collection: {
                            ...loaded.collection,
                            name,
                            tree: {
                                ...loaded.collection.tree,
                                entries: [{ ...entry, node: { ...entry.node, name } }],
                            },
                        },
                    },
                    selectedPaths: selectedPaths.map((selected) =>
                        selected === originalName ? name : selected,
                    ),
                    releaseReservation,
                };
            }
        } catch (error) {
            releaseReservation();
            throw error;
        }
    }

    public async prepare(
        payload: PrepareDownloadPayload,
        scope: DraftScope = "app",
    ): Promise<PrepareDownloadResult> {
        const sourceInput = payload.url.trim();
        const parsed = tryParseDownloadUrl(sourceInput);
        if (!parsed && !sourceInput.startsWith(EXTENDED_SHARE_PREFIX)) {
            return { status: "failed", code: "invalidUrl", message: "Invalid share URL." };
        }
        const directHeaders =
            parsed?.provider === "direct" ? normalizeDirectRequestHeaders(payload.headers) : null;
        if (directHeaders && "error" in directHeaders) {
            return { status: "failed", code: "invalidUrl", message: directHeaders.error };
        }

        const epoch = this.prepareEpochs[scope];
        const correlationId = payload.correlationId ?? randomUUID();
        const controller = new AbortController();
        this.prepareControllers.get(correlationId)?.controller.abort();
        this.prepareControllers.set(correlationId, { controller, scope });

        try {
            return await this.prepareLimit(() =>
                this.prepareDraft(
                    { ...payload, headers: directHeaders?.headers },
                    sourceInput,
                    epoch,
                    controller,
                    correlationId,
                    scope,
                ),
            );
        } finally {
            if (this.prepareControllers.get(correlationId)?.controller === controller) {
                this.prepareControllers.delete(correlationId);
            }
        }
    }

    /** Without a draft id, discards every draft of the app's new-download view (not extension drafts). */
    public discardDraft(payload: { draftId?: string }) {
        if (!payload.draftId) {
            this.abortPrepares("app");
            for (const [id, draft] of this.preparedDrafts) {
                if (draft.scope === "app") {
                    this.preparedDrafts.delete(id);
                }
            }
            return;
        }
        const pending = this.prepareControllers.get(payload.draftId);
        if (pending) {
            pending.controller.abort();
            this.prepareControllers.delete(payload.draftId);
        }
        this.preparedDrafts.delete(payload.draftId);
        for (const [id, draft] of this.preparedDrafts) {
            if (draft.correlationId === payload.draftId) {
                this.preparedDrafts.delete(id);
            }
        }
    }

    public async listZipEntries(payload: ListZipEntriesPayload): Promise<ListZipEntriesResult> {
        const staleDraft = {
            status: "failed" as const,
            code: "staleDraft" as const,
            message: "Prepared download draft is no longer available.",
        };
        const draft = this.preparedDrafts.get(payload.draftId);
        if (!draft) {
            return staleDraft;
        }
        if ("manifest" in draft.loaded || draft.loaded.provider !== "kiosk") {
            return {
                status: "failed",
                code: "unsupportedProvider",
                message: "ZIP entry browsing is not supported for this provider.",
            };
        }
        const loaded = draft.loaded;
        const found = findZipNodeById(loaded.collection.tree, payload.fileId);
        if (!found) {
            return {
                status: "failed",
                code: "zipNotFound",
                message: `ZIP file not found: ${payload.fileId}`,
            };
        }
        try {
            const indexed = await this.indexZipNode(
                loaded,
                found.zip.id,
                found.zip.size,
                payload.zipPassword,
            );
            if (this.preparedDrafts.get(draft.id) !== draft) {
                return staleDraft;
            }
            loaded.collection = {
                ...loaded.collection,
                tree: setZipEntries(loaded.collection.tree, payload.fileId, indexed.entries),
            };
            return { status: "ready", entries: indexed.entries };
        } catch (error) {
            if (isZipPasswordRequiredError(error) || isZipInvalidPasswordError(error)) {
                return {
                    status: "passwordRequired",
                    invalid: isZipInvalidPasswordError(error),
                };
            }
            logCaughtError(
                this.kd.logger,
                "DownloadService:listZipEntries",
                {
                    channel: "download:listZipEntries",
                    stage: "index",
                    draftId: payload.draftId,
                    fileId: payload.fileId,
                },
                error,
            );
            throw error;
        }
    }

    public async create(payload: CreateDownloadPayload) {
        return withLoggedError(
            this.kd.logger,
            "DownloadService:create",
            { action: "create", draftId: payload.draftId, savePath: payload.savePath },
            async () => {
                const draft = this.requirePreparedDraft(payload.draftId);
                if ("manifest" in draft.loaded) {
                    return await this.createExtendedDownload(payload, draft);
                }
                const basePath = payload.savePath.trim();
                if (!basePath || !path.isAbsolute(basePath)) {
                    throw new Error("Download save path must be absolute.");
                }
                const createCollectionSubfolder = await this.kd.setting.get(
                    "general.createCollectionSubfolder",
                );
                const startPaused = await this.kd.setting.get("transfer.startTransfersPaused");
                const asciiFilenames = draft.asciiFilenames;
                const loaded = draft.loaded;
                const selectedPaths = new Set(payload.selectedPaths);
                const renames = payload.renames ?? {};
                let tree = loaded.collection.tree;

                if (loaded.provider === "kiosk") {
                    for (const { zip, path: originalZipPath } of listZipNodes(tree)) {
                        const displayZipPath = toDisplayPath(originalZipPath, renames);
                        if (!isZipExtractMode(displayZipPath, selectedPaths)) {
                            continue;
                        }
                        if (!zip.entries) {
                            const zipPassword = payload.zipPasswords?.[zip.id];
                            const indexed = await this.indexZipNode(
                                loaded,
                                zip.id,
                                zip.size,
                                zipPassword,
                            );
                            tree = setZipEntries(tree, zip.id, indexed.entries);
                        }
                    }
                }

                tree = validateDraftTreeMutation(tree, payload.selectedPaths, renames);
                if (loaded.provider === "workupload") {
                    const usedNames = new Set<string>();
                    for (const entry of tree.entries) {
                        const safeName = this.kd.lib.fs.sanitizeDownloadPathSegment(
                            entry.node.name,
                            {
                                asciiFilenames,
                            },
                        );
                        const key = safeName.toLowerCase();
                        if (usedNames.has(key)) {
                            throw new Error("Workupload file names collide after sanitization.");
                        }
                        usedNames.add(key);
                    }
                }

                const enriched: LoadedCollection = {
                    ...loaded,
                    collection: {
                        ...loaded.collection,
                        tree,
                    },
                };
                const savePath = shouldCreateCollectionSubfolder(
                    enriched.collection.tree,
                    enriched.collection.name,
                    createCollectionSubfolder,
                )
                    ? path.join(
                          basePath,
                          this.kd.lib.fs.sanitizeDownloadPathSegment(enriched.collection.name, {
                              asciiFilenames,
                              sanitizeString: " ",
                          }),
                      )
                    : basePath;
                const target =
                    enriched.provider === "direct"
                        ? await this.claimDirectTarget(
                              enriched,
                              savePath,
                              asciiFilenames,
                              payload.selectedPaths,
                          )
                        : {
                              loaded: enriched,
                              selectedPaths: payload.selectedPaths,
                              releaseReservation: () => undefined,
                          };
                if (enriched.provider !== "direct" && this.relocationPaths.hasReservations()) {
                    const targetFiles = listSelectedDownloadPaths(
                        target.loaded.collection.tree,
                        target.selectedPaths,
                        payload.zipPasswords,
                    ).flatMap((filePath) =>
                        getAllFileTargetPaths(
                            path.join(
                                savePath,
                                this.kd.lib.fs.getSafeRelativePath(filePath, { asciiFilenames }),
                            ),
                        ),
                    );
                    this.relocationPaths.assertNoConflict(
                        { savePaths: [savePath], files: targetFiles },
                        savePath,
                        "create",
                    );
                }
                let collectionId: string;
                try {
                    collectionId = this.repository.insertDownload({
                        loaded: target.loaded,
                        url:
                            enriched.provider === "workupload"
                                ? buildWorkuploadUrl(enriched.collection.shareId, enriched.resource)
                                : enriched.provider === "direct"
                                  ? (tryParseDownloadUrl(draft.sourceInput)?.id ??
                                    draft.sourceInput)
                                  : draft.sourceInput,
                        password: enriched.passwordProtected ? draft.password : undefined,
                        requestHeaders:
                            enriched.provider === "direct"
                                ? resolveCreateRequestHeaders(
                                      payload.headers,
                                      enriched.requestHeaders,
                                  )
                                : undefined,
                        savePath,
                        selectedPaths: target.selectedPaths,
                        asciiFilenames,
                        zipPasswords: payload.zipPasswords,
                        startPaused,
                    });
                } finally {
                    target.releaseReservation();
                }
                await this.emitUpdate(collectionId);
                if (!startPaused) {
                    this.scheduler.requestSchedule();
                }
                void this.kd.setting.set("general.lastDownloadPath", basePath);
                const item = this.getEnrichedItem(collectionId);
                if (!item) {
                    throw new Error("Created download item is missing.");
                }
                this.clearPreparedDraft(draft.id);
                return item;
            },
        );
    }

    public getExtensionDraftSavePath(draftId: string) {
        const draft = this.requirePreparedDraft(draftId);
        if (draft.scope !== "extension" || !draft.savePath) {
            throw new Error("Prepared extension download draft is no longer available.");
        }
        return draft.savePath;
    }

    private requirePreparedDraft(draftId: string) {
        const draft = this.preparedDrafts.get(draftId);
        if (!draft) {
            throw new Error("Prepared download draft is no longer available.");
        }
        return draft;
    }

    private clearPreparedDraft(draftId: string) {
        this.preparedDrafts.delete(draftId);
    }

    private abortPrepares(scope?: DraftScope) {
        for (const each of scope ? [scope] : DRAFT_SCOPES) {
            this.prepareEpochs[each] += 1;
        }
        for (const [id, pending] of this.prepareControllers) {
            if (scope && pending.scope !== scope) continue;
            pending.controller.abort();
            this.prepareControllers.delete(id);
        }
    }

    private async prepareDraft(
        payload: PrepareDownloadPayload,
        sourceInput: string,
        epoch: number,
        controller: AbortController,
        correlationId: string,
        scope: DraftScope,
    ): Promise<PrepareDownloadResult> {
        if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
            return {
                status: "failed",
                code: "remoteFailure",
                message: "Preparation superseded.",
            };
        }

        const asciiFilenames =
            payload.asciiFilenames ?? (await this.kd.setting.get("general.asciiFilenames"));
        if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
            return {
                status: "failed",
                code: "remoteFailure",
                message: "Preparation superseded.",
            };
        }

        const attempt = async (password?: string) => {
            const loadPayload = {
                url: sourceInput,
                password,
                headers: payload.headers,
                signal: controller.signal,
            };
            const loaded = sourceInput.startsWith(EXTENDED_SHARE_PREFIX)
                ? await this.loadExtendedCollection(loadPayload)
                : await this.loadCollectionUnlocked(loadPayload, asciiFilenames);
            if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
                throw new DOMException("The operation was aborted.", "AbortError");
            }
            return { loaded, password };
        };

        try {
            let prepared: Awaited<ReturnType<typeof attempt>>;
            try {
                prepared = await attempt(payload.password);
            } catch (error) {
                const invalid =
                    isCollectionInvalidPasswordError(error) ||
                    isExtendedShareInvalidPasswordError(error);
                const required =
                    isCollectionPasswordRequiredError(error) ||
                    isExtendedSharePasswordRequiredError(error);
                if (payload.password && invalid) {
                    return { status: "passwordRequired", invalid: true };
                }
                if (!payload.password && required) {
                    const settings = await this.kd.setting.getMany([
                        "general.autoTryCollectionPasswords",
                        "general.collectionPasswordList",
                    ]);
                    if (!settings["general.autoTryCollectionPasswords"]) {
                        return { status: "passwordRequired", invalid: false };
                    }
                    let matched: Awaited<ReturnType<typeof attempt>> | null = null;
                    for (const candidate of settings["general.collectionPasswordList"]) {
                        if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
                            throw new DOMException("The operation was aborted.", "AbortError");
                        }
                        try {
                            matched = await attempt(candidate);
                            break;
                        } catch (candidateError) {
                            if (
                                !isCollectionInvalidPasswordError(candidateError) &&
                                !isExtendedShareInvalidPasswordError(candidateError)
                            ) {
                                throw candidateError;
                            }
                        }
                    }
                    if (!matched) {
                        return { status: "passwordRequired", invalid: false };
                    }
                    prepared = matched;
                } else {
                    throw error;
                }
            }

            const savePath =
                scope === "extension" ? await this.kd.setting.getDownloadSavePath() : undefined;
            if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
                return {
                    status: "failed",
                    code: "remoteFailure",
                    message: "Preparation superseded.",
                };
            }

            const id = randomUUID();
            this.preparedDrafts.set(id, {
                id,
                sourceInput,
                password: prepared.password,
                asciiFilenames,
                correlationId,
                scope,
                savePath,
                loaded: prepared.loaded,
            });
            if (scope === "extension") {
                const extensionIds = [...this.preparedDrafts.values()]
                    .filter((draft) => draft.scope === "extension")
                    .map((draft) => draft.id);
                for (const staleId of extensionIds.slice(0, -MAX_EXTENSION_DRAFTS)) {
                    this.preparedDrafts.delete(staleId);
                }
            }
            const collection = prepared.loaded.collection;
            return {
                status: "ready",
                draftId: id,
                collection:
                    "resource" in prepared.loaded
                        ? { ...collection, resource: prepared.loaded.resource }
                        : collection,
            };
        } catch (error) {
            if (epoch !== this.prepareEpochs[scope] || controller.signal.aborted) {
                return {
                    status: "failed",
                    code: "remoteFailure",
                    message: "Preparation superseded.",
                };
            }
            const direct = tryParseDownloadUrl(sourceInput)?.provider === "direct";
            logCaughtError(
                this.kd.logger,
                "DownloadService:prepare",
                {
                    channel: "download:prepare",
                    stage: "load",
                    url: direct ? toLogUrl(sourceInput) : sourceInput,
                    ...(direct ? { requestHeaderNames: Object.keys(payload.headers ?? {}) } : {}),
                },
                error,
            );
            return {
                status: "failed",
                code: "remoteFailure",
                message: error instanceof Error ? error.message : String(error),
            };
        }
    }

    private async loadCollectionUnlocked(
        payload: {
            url: string;
            password?: string;
            headers?: DirectRequestHeaders;
            signal?: AbortSignal;
        },
        asciiFilenames: boolean,
    ): Promise<LoadedCollection> {
        const parsed = tryParseDownloadUrl(payload.url);
        if (!parsed) {
            throw new Error("Invalid share URL.");
        }
        if (parsed.provider === "direct") {
            return this.directApi.loadCollection(
                { url: parsed.id, headers: payload.headers, signal: payload.signal },
                asciiFilenames,
            );
        }
        if (parsed.provider === "transfer") {
            return this.transferApi.loadCollection(payload);
        }
        if (parsed.provider === "mega") {
            return this.megaApi.loadCollection(payload);
        }
        if (parsed.provider === "workupload") {
            return this.normalizeWorkuploadCollection(
                await this.workuploadApi.loadCollection(payload),
                asciiFilenames,
            );
        }
        return this.api.loadCollection(payload);
    }

    /**
     * The MEGA transfer quota belongs to the IP or account, so every running Mega collection is
     * stopped together. Runs synchronously so in-flight chunks are aborted (kept pending) before
     * the failing range is handled; the reason stays on the collection until it runs again.
     */
    private pauseMegaCollectionsForQuota(error: MegaQuotaExceededError) {
        const collections = this.repository
            .listRunnableCollections()
            .filter(
                (collection) =>
                    collection.provider === "mega" && !this.relocatingIds.has(collection.id),
            );
        if (collections.length === 0) {
            return;
        }
        const loggedIn = Boolean(this.kd.service.mega.getSessionId());
        const pausedAt = Date.now();
        const reason: DownloadPauseReason = {
            kind: "megaQuota",
            pausedAt,
            resumeAt: error.timeLeftMs === undefined ? null : pausedAt + error.timeLeftMs,
        };
        this.kd.logger.warn(
            {
                collectionIds: collections.map((collection) => collection.id),
                timeLeftMs: error.timeLeftMs,
                loggedIn,
            },
            "DownloadService:megaQuotaExceeded",
        );
        for (const collection of collections) {
            this.scheduler.pauseCollection(collection.id);
            this.repository.pauseCollection(collection.id, reason);
        }
        void (async () => {
            for (const collection of collections) {
                await this.emitUpdate(collection.id);
            }
            await this.kd.service.transfer.refreshPowerSaveBlock();
            await this.scheduleMegaQuotaResume();
        })().catch((emitError: unknown) => {
            logCaughtError(
                this.kd.logger,
                "DownloadService:megaQuotaExceeded",
                { stage: "emit-update" },
                emitError,
            );
        });
    }

    /**
     * Re-arms the single timer that resumes quota-paused Mega collections. Called after a quota
     * pause, on startup and when the auto-resume setting changes; a no-op while the setting is off.
     */
    public async scheduleMegaQuotaResume() {
        const autoResume = await this.kd.setting.get("transfer.megaQuotaAutoResume");
        // Cleared only after the await so overlapping calls cannot leave an orphaned timer.
        if (this.megaQuotaResumeTimer) {
            clearTimeout(this.megaQuotaResumeTimer);
            this.megaQuotaResumeTimer = null;
        }
        if (!autoResume) {
            return;
        }
        const resumeTimes = this.repository
            .listMegaQuotaPausedCollections()
            .filter((collection) => !this.relocatingIds.has(collection.id))
            .map((collection) => megaQuotaResumeTime(collection.pauseReasonJson))
            .filter((time) => time !== undefined);
        if (resumeTimes.length === 0) {
            return;
        }
        // setTimeout overflows above ~24.8 days; a long wait is simply re-armed.
        const delayMs = Math.min(Math.max(0, Math.min(...resumeTimes) - Date.now()), 2 ** 31 - 1);
        this.megaQuotaResumeTimer = setTimeout(() => {
            this.megaQuotaResumeTimer = null;
            void this.resumeDueMegaQuotaCollections();
        }, delayMs);
    }

    private async resumeDueMegaQuotaCollections() {
        const now = Date.now();
        for (const collection of this.repository.listMegaQuotaPausedCollections()) {
            if (this.relocatingIds.has(collection.id)) {
                continue;
            }
            const resumeAt = megaQuotaResumeTime(collection.pauseReasonJson);
            if (resumeAt === undefined || resumeAt > now) {
                continue;
            }
            try {
                this.repository.resumeCollection(collection.id, false, {
                    preserveUserPauses: true,
                });
                this.scheduler.resumeCollection(collection.id);
                await this.emitUpdate(collection.id);
            } catch (error) {
                logCaughtError(
                    this.kd.logger,
                    "DownloadService:megaQuotaAutoResume",
                    { collectionId: collection.id, name: collection.name, resumeAt },
                    error,
                );
            }
        }
        await this.scheduleMegaQuotaResume();
    }

    private normalizeWorkuploadCollection(
        loaded: LoadedWorkuploadCollection,
        asciiFilenames: boolean,
    ): LoadedWorkuploadCollection {
        return {
            ...loaded,
            collection: {
                ...loaded.collection,
                tree: uniquifyWorkuploadTree(loaded.collection.tree, (name) =>
                    this.kd.lib.fs.sanitizeDownloadPathSegment(name, { asciiFilenames }),
                ).tree,
            },
        };
    }

    private async loadExtendedCollection(
        payload: LoadCollectionPayload & { signal?: AbortSignal },
    ): Promise<LoadedExtendedCollection> {
        if (payload.signal?.aborted) {
            throw payload.signal.reason;
        }
        const sourceInput = payload.url.trim();
        const manifest = await decodeExtendedShare(sourceInput, payload.password);
        const sources: LoadedKioskCollection[] = [];
        for (const [index, collectionId] of manifest.collectionIds.entries()) {
            if (payload.signal?.aborted) {
                throw payload.signal.reason;
            }
            this.kd.ipc.sendToMainWindow("download:extended-load-progress", {
                current: index + 1,
                total: manifest.collectionIds.length,
                url: sourceInput,
            });
            sources.push(
                await this.api.loadCollection({
                    url: buildShareUrl(uuidBytesToShareId(collectionId)),
                    password: payload.password,
                    signal: payload.signal,
                }),
            );
        }
        const expires = sources[0]?.collection.expires;
        if (expires == null || sources.some((source) => source.collection.expires !== expires)) {
            throw new Error("확장 공유의 컬렉션 만료 시각이 일치하지 않습니다.");
        }
        const remoteFilesBySource = sources.map(
            (source) =>
                new Map(
                    flattenRemoteFiles(source.collection.tree).map((file) => [file.remoteId, file]),
                ),
        );
        for (const splitFile of manifest.splitFiles) {
            for (const piece of splitFile.pieces) {
                const remote = remoteFilesBySource[piece.sourceIndex]?.get(
                    piece.remoteFileId.toString("hex"),
                );
                if (!remote || (piece.remoteOffset ?? 0) + piece.length > remote.size) {
                    throw new Error(`확장 공유의 파일 조각이 일치하지 않습니다: ${splitFile.path}`);
                }
            }
        }

        const splitRemoteIds = new Set(
            manifest.splitFiles.flatMap((file) =>
                file.pieces.map((piece) => piece.remoteFileId.toString("hex")),
            ),
        );
        const logicalFiles = sources
            .flatMap((source) => flattenRemoteFiles(source.collection.tree))
            .filter((file) => !splitRemoteIds.has(file.remoteId))
            .map((file) => ({ path: file.path, name: file.name, size: file.size }));
        logicalFiles.push(
            ...manifest.splitFiles.map((file) => ({
                path: file.path,
                name: path.basename(file.path),
                size: file.size,
            })),
        );
        const name = sources[0].collection.name.replace(/ \(1\/\d+\)$/, "");
        return {
            manifest,
            sources,
            collection: {
                shareId: createHash("sha256").update(sourceInput).digest("base64url").slice(0, 22),
                name,
                expires,
                segmentSize: sources[0].collection.segmentSize,
                passwordProtected: Boolean(payload.password),
                provider: "extended",
                tree: buildDirTreeFromFiles(logicalFiles),
            },
        };
    }

    private async createExtendedDownload(
        payload: CreateDownloadPayload,
        draft: PreparedDownloadDraft,
    ) {
        if (!("manifest" in draft.loaded)) {
            throw new Error("Prepared draft is not an extended share.");
        }
        const sourceInput = draft.sourceInput;
        const loaded = draft.loaded;
        const renames = payload.renames ?? {};
        const logicalTree = validateDraftTreeMutation(
            loaded.collection.tree,
            payload.selectedPaths,
            renames,
        );
        const basePath = payload.savePath.trim();
        if (!basePath || !path.isAbsolute(basePath)) {
            throw new Error("Download save path must be absolute.");
        }
        const createCollectionSubfolder = await this.kd.setting.get(
            "general.createCollectionSubfolder",
        );
        const startPaused = await this.kd.setting.get("transfer.startTransfersPaused");
        const asciiFilenames = draft.asciiFilenames;
        const savePath = shouldCreateCollectionSubfolder(
            logicalTree,
            loaded.collection.name,
            createCollectionSubfolder,
        )
            ? path.join(
                  basePath,
                  this.kd.lib.fs.sanitizeDownloadPathSegment(loaded.collection.name, {
                      asciiFilenames,
                      sanitizeString: " ",
                  }),
              )
            : basePath;
        const bundleId = randomUUID();
        const storedManifest: StoredExtendedManifest = {
            renames,
            selectedPaths: [...new Set(payload.selectedPaths)],
            splitFiles: loaded.manifest.splitFiles.map((file) => ({
                path: toDisplayPath(file.path, renames),
                size: file.size,
                ...(file.sha256 ? { sha256: file.sha256.toString("hex") } : {}),
                pieces: file.pieces.map((piece) => ({
                    sourceIndex: piece.sourceIndex,
                    remoteFileId: piece.remoteFileId.toString("hex"),
                    offset: piece.offset,
                    length: piece.length,
                    ...(piece.remoteOffset ? { remoteOffset: piece.remoteOffset } : {}),
                })),
            })),
        };
        const selected = new Set(payload.selectedPaths);
        if (this.relocationPaths.hasReservations()) {
            const tempRoot = path.join(path.resolve(savePath), getBundleTempDirName(bundleId));
            const targetFiles: string[] = [];
            const splitRemoteIds = new Set(
                storedManifest.splitFiles.flatMap((file) =>
                    file.pieces.map((piece) => piece.remoteFileId),
                ),
            );
            for (const splitFile of storedManifest.splitFiles) {
                if (!selected.has(splitFile.path)) continue;
                const finalPath = path.join(
                    savePath,
                    this.kd.lib.fs.getSafeRelativePath(splitFile.path, { asciiFilenames }),
                );
                targetFiles.push(...getBundleSplitTargetPaths(finalPath));
            }
            for (const source of loaded.sources) {
                for (const file of flattenRemoteFiles(source.collection.tree)) {
                    if (splitRemoteIds.has(file.remoteId)) continue;
                    const displayPath = toDisplayPath(file.path, renames);
                    if (!selected.has(displayPath)) continue;
                    targetFiles.push(
                        path.join(
                            savePath,
                            this.kd.lib.fs.getSafeRelativePath(displayPath, { asciiFilenames }),
                        ),
                    );
                }
            }
            this.relocationPaths.assertNoConflict(
                { savePaths: [savePath], files: targetFiles, exclusiveDirs: [tempRoot] },
                savePath,
                "create",
            );
        }
        this.repository.insertBundle({
            id: bundleId,
            sourceInput,
            password: draft.password,
            name: loaded.collection.name,
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(storedManifest),
            savePath,
            expires: loaded.collection.expires,
            startPaused,
        });

        let createdCollections = 0;
        try {
            for (let sourceIndex = 0; sourceIndex < loaded.sources.length; sourceIndex += 1) {
                const source = loaded.sources[sourceIndex];
                const logicalPathsByRemoteId = new Map<string, string[]>();
                for (const file of storedManifest.splitFiles) {
                    for (const piece of file.pieces) {
                        if (piece.sourceIndex !== sourceIndex) continue;
                        const paths = logicalPathsByRemoteId.get(piece.remoteFileId) ?? [];
                        paths.push(file.path);
                        logicalPathsByRemoteId.set(piece.remoteFileId, paths);
                    }
                }
                const selectedPhysicalPaths = flattenRemoteFiles(source.collection.tree)
                    .filter((file) => {
                        const logicalPaths = logicalPathsByRemoteId.get(file.remoteId);
                        return logicalPaths
                            ? logicalPaths.some((logicalPath) => selected.has(logicalPath))
                            : selected.has(toDisplayPath(file.path, renames));
                    })
                    .map((file) => file.path);
                if (selectedPhysicalPaths.length === 0) continue;
                this.repository.insertDownload({
                    loaded: source,
                    url: buildShareUrl(source.collection.shareId),
                    password: draft.password,
                    savePath: path.join(
                        savePath,
                        getBundleTempDirName(bundleId),
                        String(sourceIndex),
                    ),
                    selectedPaths: selectedPhysicalPaths,
                    asciiFilenames,
                    bundleId,
                    ordinal: sourceIndex,
                    startPaused,
                });
                createdCollections += 1;
            }
            if (createdCollections === 0) throw new Error("No files selected.");
        } catch (error) {
            this.repository.deleteBundle(bundleId);
            throw error;
        }

        this.createReassemblyCoordinator(bundleId, storedManifest);
        await this.emitUpdate(bundleId);
        if (!startPaused) {
            this.scheduler.requestSchedule();
        }
        void this.kd.setting.set("general.lastDownloadPath", basePath);
        const item = this.getEnrichedItem(bundleId);
        if (!item) {
            throw new Error("Created extended download item is missing.");
        }
        this.clearPreparedDraft(draft.id);
        return item;
    }

    private async indexZipNode(
        loaded: LoadedKioskCollection,
        remoteFileId: string,
        fileSize: number,
        zipPassword?: string,
    ) {
        const segments = await this.api.getSegments(remoteFileId, loaded.cat);
        return indexZipFromSegments({
            kd: this.kd,
            collectionId: loaded.collection.shareId,
            shareId: loaded.collection.shareId,
            remoteFileId,
            segments,
            segmentSize: loaded.collection.segmentSize,
            fileSize,
            zipPassword,
        });
    }

    public async list() {
        return this.publisher.snapshot(
            this.repository.listItems().map((item) => this.enrichItem(item)),
        );
    }

    public async pauseCollection(collectionId: string) {
        return withLoggedError(
            this.kd.logger,
            "DownloadService:pauseCollection",
            { action: "pause", collectionId },
            async () => {
                this.assertNotRelocating(collectionId);
                const bundle = this.repository.getBundle(collectionId);
                if (bundle) {
                    const collections = this.repository.listBundleCollections(bundle.id);
                    for (const collection of collections) {
                        if (collection.status === "completed") continue;
                        this.scheduler.pauseCollection(collection.id);
                        this.repository.pauseCollection(collection.id);
                    }
                    this.repository.markBundleStatus(bundle.id, "paused");
                    await this.emitUpdate(bundle.id);
                    await this.kd.service.transfer.refreshPowerSaveBlock();
                    return;
                }
                this.scheduler.pauseCollection(collectionId);
                this.repository.pauseCollection(collectionId);
                await this.emitUpdate(collectionId);
                await this.kd.service.transfer.refreshPowerSaveBlock();
            },
        );
    }

    public async resumeCollection(collectionId: string, options: ResumePayload = {}) {
        return withLoggedError(
            this.kd.logger,
            "DownloadService:resumeCollection",
            { action: "resume", collectionId, force: Boolean(options.force) },
            async () => {
                const pending = this.pendingRelocations.get(collectionId);
                if (options.force && pending) {
                    const status = await this.retryRelocationRecovery(collectionId, pending);
                    if (status === "completed") {
                        await this.emitUpdate(collectionId);
                        return;
                    }
                }
                this.assertNotRelocating(collectionId);
                const bundle = this.repository.getBundle(collectionId);
                if (bundle) {
                    const collections = this.repository.listBundleCollections(bundle.id);
                    if (
                        collections.length > 0 &&
                        collections.every((collection) => collection.status === "completed")
                    ) {
                        this.repository.markBundleStatus(bundle.id, "queued");
                        await this.finalizeDownloadBundle(bundle.id);
                        await this.emitUpdate(bundle.id);
                        return;
                    }
                    for (const collection of collections) {
                        if (collection.status === "completed") continue;
                        if (this.repository.ensureCollectionNotExpired(collection.id)) continue;
                        this.repository.resumeCollection(collection.id, Boolean(options.force));
                        this.scheduler.resumeCollection(collection.id);
                    }
                    this.repository.markBundleStatus(bundle.id, "queued");
                    await this.emitUpdate(bundle.id);
                    return;
                }
                if (this.repository.ensureCollectionNotExpired(collectionId)) {
                    await this.emitUpdate(collectionId);
                    return;
                }
                this.repository.resumeCollection(collectionId, Boolean(options.force));
                this.scheduler.resumeCollection(collectionId);
                await this.emitUpdate(collectionId);
            },
        );
    }

    public async pauseFile(downloadId: string, fileId: string) {
        this.assertNotRelocating(downloadId);
        const bundle = this.repository.getBundle(downloadId);
        if (bundle) {
            for (const file of this.listLogicalBundleFiles(bundle.id, fileId)) {
                this.scheduler.pauseFile(file.id);
                this.repository.pauseFile(file.id);
                this.repository.recomputeCollectionStatus(file.collectionId);
            }
            await this.emitUpdate(bundle.id);
            await this.kd.service.transfer.refreshPowerSaveBlock();
            return this.getEnrichedItem(bundle.id);
        }
        const file = this.repository.getFile(fileId);
        if (!file) {
            return null;
        }
        this.scheduler.pauseFile(fileId);
        this.repository.pauseFile(fileId);
        this.repository.recomputeCollectionStatus(file.collectionId);
        await this.emitUpdate(file.collectionId);
        await this.kd.service.transfer.refreshPowerSaveBlock();
        return this.getEnrichedItem(file.collectionId);
    }

    public async resumeFile(downloadId: string, fileId: string, options: ResumePayload = {}) {
        this.assertNotRelocating(downloadId);
        const bundle = this.repository.getBundle(downloadId);
        if (bundle) {
            for (const file of this.listLogicalBundleFiles(bundle.id, fileId)) {
                if (this.repository.ensureCollectionNotExpired(file.collectionId)) continue;
                this.repository.resumeFile(file.id, Boolean(options.force));
                this.repository.markCollectionStatus(file.collectionId, "queued");
                this.scheduler.resumeFile(file.id);
            }
            this.repository.markBundleStatus(bundle.id, "queued");
            await this.emitUpdate(bundle.id);
            return this.getEnrichedItem(bundle.id);
        }
        const file = this.repository.getFile(fileId);
        if (!file) {
            return null;
        }
        if (this.repository.ensureCollectionNotExpired(file.collectionId)) {
            await this.emitUpdate(file.collectionId);
            return this.getEnrichedItem(file.collectionId);
        }
        this.repository.resumeFile(fileId, Boolean(options.force));
        this.repository.markCollectionStatus(file.collectionId, "queued");
        this.scheduler.resumeFile(fileId);
        await this.emitUpdate(file.collectionId);
        return this.getEnrichedItem(file.collectionId);
    }

    public async includeFile(downloadId: string, fileId: string) {
        this.assertNotRelocating(downloadId);
        const file = this.repository.getFile(fileId);
        if (!file) {
            return null;
        }
        if (this.repository.ensureCollectionNotExpired(file.collectionId)) {
            await this.emitUpdate(file.collectionId);
            return this.getEnrichedItem(file.collectionId);
        }
        await withLoggedError(
            this.kd.logger,
            "DownloadService:includeFile",
            {
                channel: "download:includeFile",
                stage: "include",
                downloadId,
                fileId,
                filePath: file.path,
            },
            () => {
                if (
                    file.selected === 0 &&
                    file.completedElsewhere !== 1 &&
                    this.relocationPaths.hasReservations()
                ) {
                    const collection = this.repository.getCollection(file.collectionId);
                    if (collection) {
                        this.assertIncludePathsAvailable(collection, [file]);
                    }
                }
                this.repository.includeFile(fileId);
            },
        );
        this.repository.markCollectionStatus(file.collectionId, "queued");
        this.scheduler.resumeFile(fileId);
        await this.emitUpdate(file.collectionId);
        return this.getEnrichedItem(file.collectionId);
    }

    public async includeFolder(downloadId: string, folderPath: string) {
        this.assertNotRelocating(downloadId);
        const collection = this.repository.getCollection(downloadId);
        if (!collection) {
            return null;
        }
        if (this.repository.ensureCollectionNotExpired(downloadId)) {
            await this.emitUpdate(downloadId);
            return this.getEnrichedItem(downloadId);
        }

        const fileIds = await withLoggedError(
            this.kd.logger,
            "DownloadService:includeFolder",
            {
                channel: "download:includeFolder",
                stage: "include",
                downloadId,
                folderPath,
            },
            () => {
                if (this.relocationPaths.hasReservations()) {
                    const files = this.repository
                        .listFiles(downloadId)
                        .filter(
                            (file) =>
                                file.selected === 0 &&
                                file.completedElsewhere !== 1 &&
                                isUnderFolderPath(file.path, folderPath),
                        );
                    if (files.length > 0) this.assertIncludePathsAvailable(collection, files);
                }
                return this.repository.includeFolder(downloadId, folderPath);
            },
        );

        if (fileIds.length === 0) {
            return this.getEnrichedItem(downloadId);
        }

        this.repository.markCollectionStatus(downloadId, "queued");
        for (const fileId of fileIds) {
            this.scheduler.resumeFile(fileId);
        }
        await this.emitUpdate(downloadId);
        return this.getEnrichedItem(downloadId);
    }

    private assertIncludePathsAvailable(
        collection: DownloadCollectionRow,
        files: DownloadFileRow[],
    ) {
        const safePath = (name: string) =>
            this.kd.lib.fs.getSafeRelativePath(name, {
                asciiFilenames: collection.asciiFilenames === 1,
            });
        const targets = files.flatMap((file) =>
            getAllFileTargetPaths(path.join(collection.savePath, safePath(file.path))),
        );
        const savePaths = [collection.savePath];
        const bundle = collection.bundleId && this.repository.getBundle(collection.bundleId);
        if (bundle) {
            const manifest = this.parseStoredManifest(bundle.id, bundle.manifestJson);
            if (!manifest) throw new Error("확장 공유 매니페스트를 읽지 못했습니다.");
            savePaths.push(bundle.savePath);
            const included = new Set(files.map((file) => file.remoteId));
            const splitIds = new Set<string>();
            const selected = manifest.selectedPaths && new Set(manifest.selectedPaths);
            for (const split of manifest.splitFiles) {
                let affected = false;
                for (const piece of split.pieces) {
                    if (piece.sourceIndex !== collection.ordinal) continue;
                    splitIds.add(piece.remoteFileId);
                    if (included.has(piece.remoteFileId)) affected = true;
                }
                if (affected && (!selected || selected.has(split.path))) {
                    targets.push(
                        ...getBundleSplitTargetPaths(
                            path.join(bundle.savePath, safePath(split.path)),
                        ),
                    );
                }
            }
            for (const file of files) {
                if (!splitIds.has(file.remoteId)) {
                    targets.push(
                        path.join(
                            bundle.savePath,
                            safePath(toDisplayPath(file.path, manifest.renames)),
                        ),
                    );
                }
            }
        }
        this.relocationPaths.assertNoConflict({ savePaths, files: targets }, collection.savePath);
    }

    public async remove(collectionId: string) {
        return withLoggedError(
            this.kd.logger,
            "DownloadService:remove",
            { action: "remove", collectionId },
            async () => {
                this.assertNotRelocating(collectionId);
                const bundle = this.repository.getBundle(collectionId);
                if (bundle) {
                    const coordinator = this.reassemblyCoordinators.get(bundle.id);
                    if (coordinator) {
                        await coordinator.teardown();
                        this.reassemblyCoordinators.delete(bundle.id);
                    }
                    const collections = this.repository.listBundleCollections(bundle.id);
                    // Park every collection first: settling runs of one collection trigger
                    // schedule(), which would otherwise start files of a sibling still queued.
                    for (const collection of collections) {
                        this.repository.markCollectionStatus(collection.id, "paused");
                    }
                    for (const collection of collections) {
                        await this.scheduler.removeCollection(collection.id);
                    }
                    const filesByCollection = collections.map(
                        (collection) =>
                            [collection, this.repository.listFiles(collection.id)] as const,
                    );
                    this.repository.deleteBundle(bundle.id);
                    for (const [collection, files] of filesByCollection) {
                        await this.scheduler.cleanupPartFiles(collection, files);
                    }
                    await removeTree(
                        path.join(bundle.savePath, getBundleTempDirName(bundle.id)),
                    ).catch(() => undefined);
                    await this.emitRemoved(collectionId);
                    await this.kd.service.transfer.refreshPowerSaveBlock();
                    return;
                }
                const collection = this.repository.getCollection(collectionId);
                await this.scheduler.removeCollection(collectionId);
                const files = collection ? this.repository.listFiles(collectionId) : [];
                this.repository.deleteCollection(collectionId);
                if (collection) {
                    await this.scheduler.cleanupPartFiles(collection, files);
                }
                await this.emitRemoved(collectionId);
                await this.kd.service.transfer.refreshPowerSaveBlock();
            },
        );
    }

    public async openFolder(collectionId: string) {
        const collection = this.repository.getCollection(collectionId);
        const bundle = this.repository.getBundle(collectionId);
        const savePath = bundle?.savePath ?? collection?.savePath;
        if (!savePath) {
            throw new Error("Download item not found.");
        }
        await fse.ensureDir(savePath);
        const result = await shell.openPath(savePath);
        if (result) {
            throw new Error(result);
        }
    }

    public async changeSavePath(
        id: string,
        nextSavePath: string,
        options: ChangeSavePathOptions = {},
    ) {
        this.assertNotRelocating(id);
        const bundle = this.repository.getBundle(id);
        const collection = bundle ? null : this.repository.getCollection(id);
        if (!bundle && !collection) {
            throw new Error("Download item not found.");
        }

        // Acquire relocation locks synchronously before the first await so a duplicate request
        // for the same item cannot interleave while target directory validation is pending.
        const lockIds = bundle
            ? [bundle.id, ...this.repository.listBundleCollections(bundle.id).map((c) => c.id)]
            : [collection!.id];
        for (const lockId of lockIds) {
            this.assertNotRelocating(lockId);
        }
        for (const lockId of lockIds) {
            this.relocatingIds.add(lockId);
        }
        const currentSavePath = bundle ? bundle.savePath : collection!.savePath;
        const logContext: Record<string, unknown> = {
            channel: "download:changeSavePath",
            action: "change-save-path",
            stage: "validate",
            collectionId: id,
            collectionName: bundle ? bundle.name : collection!.name,
            isBundle: Boolean(bundle),
            oldSavePath: currentSavePath,
            requestedSavePath: nextSavePath,
            rollbackState: "none",
        };

        try {
            const resolvedNext = await validateTargetDirectory(nextSavePath, this.kd.lib.fs);
            logContext.nextSavePath = resolvedNext;
            if (
                isSamePath(
                    resolveClaimDirectory(currentSavePath),
                    resolveClaimDirectory(resolvedNext),
                )
            ) {
                return this.getEnrichedItem(id);
            }
            if (bundle) {
                return await this.changeBundleSavePath(bundle, resolvedNext, lockIds, logContext);
            }
            return await this.changeCollectionSavePath(
                collection!.id,
                resolvedNext,
                options,
                logContext,
            );
        } catch (error) {
            if (error instanceof RelocationMoveError) {
                logContext.rollbackState = error.rollbackState;
                logContext.movedCount = error.movedCount;
                logContext.rollbackErrors = error.rollbackErrors;
            }
            const pending = this.pendingRelocations.get(id);
            if (pending) {
                if (error instanceof Error) error.message = `${pending.message} (${error.message})`;
                try {
                    await this.emitUpdate(id);
                    await this.kd.service.transfer.refreshPowerSaveBlock();
                } catch (notificationError) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:changeSavePath",
                        { ...logContext, stage: "publish-recovery" },
                        notificationError,
                    );
                }
            }
            if (
                !(error instanceof Error && error.message === SAVE_PATH_STOP_CONFIRMATION_REQUIRED)
            ) {
                logCaughtError(this.kd.logger, "DownloadService:changeSavePath", logContext, error);
            }
            throw error;
        } finally {
            const pending = this.pendingRelocations.get(id);
            if (pending) {
                pending.busy = false;
            } else {
                this.releaseRelocation(id, lockIds);
            }
            if (collection?.provider === "mega") {
                await this.scheduleMegaQuotaResume().catch((error: unknown) => {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:changeSavePath",
                        { stage: "reschedule-mega-quota", collectionId: collection.id },
                        error,
                    );
                });
            }
        }
    }

    private assertNotRelocating(id: string) {
        if (this.relocatingIds.has(id)) {
            throw new Error(
                this.pendingRelocations.get(id)?.message ??
                    "저장 경로를 변경하는 중입니다. 완료된 후 다시 시도하세요.",
            );
        }
    }

    private releaseRelocation(id: string, lockIds: string[]) {
        this.relocationPaths.release(id);
        for (const lockId of lockIds) {
            this.relocationEventSuppressedIds.delete(lockId);
            this.relocatingIds.delete(lockId);
        }
    }

    private async moveDownloadFiles(id: string, plan: RelocationPlan, onCommit: () => void) {
        // Record both locations before changing disk. The save-path transaction clears the plan.
        if (plan.moves.length) await this.repository.saveRelocationPlan(id, plan);
        try {
            return await executeRelocationMoves({ ...plan, onCommit });
        } catch (error) {
            if (RelocationMoveError.isPartialRollback(error)) {
                this.requireRelocationRecovery(id, plan);
            } else if (plan.moves.length) {
                try {
                    this.repository.clearRelocationPlan(id);
                } catch (cleanupError) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:changeSavePath",
                        { collectionId: id, stage: "clear-relocation-plan" },
                        cleanupError,
                    );
                    this.requireRelocationRecovery(id, plan);
                }
            }
            throw error;
        }
    }

    private requireRelocationRecovery(id: string, plan: RelocationPlan) {
        const message = `${RELOCATION_RECOVERY_REQUIRED} 새 폴더(${plan.destBasePath})로 이동한 파일을 원래 폴더(${plan.oldSavePath})로 복구한 뒤 다시 시도하세요. 같은 이름의 파일은 덮어쓰지 말고 별도로 보관하세요.`;
        const pending = { plan, message, busy: true };
        this.pendingRelocations.set(id, pending);
        try {
            this.repository.markRelocationRecoveryRequired(id, message);
        } catch (error) {
            logCaughtError(
                this.kd.logger,
                "DownloadService:changeSavePath",
                {
                    collectionId: id,
                    stage: "mark-recovery-required",
                    oldSavePath: plan.oldSavePath,
                    nextSavePath: plan.destBasePath,
                },
                error,
            );
        }
        return pending;
    }

    private async restorePendingRelocations() {
        for (const { id, plan } of await this.repository.listRelocationPlans()) {
            if (this.relocatingIds.has(id)) continue;
            const bundle = this.repository.getBundle(id);
            const collectionIds = bundle
                ? this.repository.listBundleCollections(id).map((child) => child.id)
                : [id];
            const savePaths = [plan.oldSavePath, plan.destBasePath];
            this.relocationPaths.restore(id, {
                savePaths,
                files: plan.moves.flatMap((move) => [move.src, move.dest]),
                exclusiveDirs: bundle
                    ? savePaths.map((dir) => path.join(dir, getBundleTempDirName(id)))
                    : [],
            });
            for (const lockId of [id, ...collectionIds]) {
                this.relocatingIds.add(lockId);
                this.relocationEventSuppressedIds.add(lockId);
            }
            const pending = this.requireRelocationRecovery(id, plan);
            try {
                for (const collectionId of collectionIds) {
                    await this.scheduler.suspendCollection(collectionId);
                }
            } finally {
                pending.busy = false;
            }
        }
    }

    private async retryRelocationRecovery(id: string, pending: PendingRelocation) {
        if (pending.busy) throw new Error(pending.message);
        pending.busy = true;
        try {
            this.repository.markRelocationRecoveryRequired(id, pending.message);
            await verifyRestoredFiles(pending.plan);
            const collectionIds = this.repository.getBundle(id)
                ? this.repository.listBundleCollections(id).map((child) => child.id)
                : [id];
            const status = this.repository.finishRelocationRecovery(id);
            this.pendingRelocations.delete(id);
            this.releaseRelocation(id, [id, ...collectionIds]);
            for (const collectionId of collectionIds) {
                this.scheduler.resumeSuspendedCollection(collectionId, false);
            }
            return status;
        } finally {
            pending.busy = false;
        }
    }

    private hasActiveNonResumableFile(collection: DownloadCollectionRow) {
        const provider = collection.provider;
        if (provider !== "workupload" && provider !== "direct") {
            return false;
        }
        return this.repository
            .listFiles(collection.id)
            .some(
                (file) =>
                    file.selected === 1 &&
                    file.status !== "completed" &&
                    (file.status === "downloading" ||
                        file.status === "inflating" ||
                        this.scheduler.isFileActive(file.id)) &&
                    readRangeSupported(provider, file.sourceMetaJson) !== true,
            );
    }

    private async changeCollectionSavePath(
        collectionId: string,
        resolvedNext: string,
        options: ChangeSavePathOptions,
        logContext: Record<string, unknown>,
    ) {
        const collection = this.repository.getCollection(collectionId);
        if (!collection) {
            throw new Error("Download item not found.");
        }
        const resolvedOld = path.resolve(collection.savePath);
        if (!options.allowResetNonResumable && this.hasActiveNonResumableFile(collection)) {
            throw new Error(SAVE_PATH_STOP_CONFIRMATION_REQUIRED);
        }

        const wasActive = isActiveDownloadStatus(collection.status);
        const resume = () => {
            this.relocationEventSuppressedIds.delete(collection.id);
            const latest = this.repository.getCollection(collection.id);
            const shouldSchedule =
                wasActive && latest !== null && isActiveDownloadStatus(latest.status);
            this.scheduler.resumeSuspendedCollection(collection.id, shouldSchedule);
        };
        this.relocationEventSuppressedIds.add(collection.id);
        try {
            logContext.stage = "suspend";
            await this.scheduler.suspendCollection(collection.id);

            logContext.stage = "plan";
            const files = this.repository
                .listFiles(collection.id)
                .filter((file) => file.selected === 1 && file.completedElsewhere !== 1);
            const otherPersisted = this.collectPersistedPathClaim({
                excludedCollectionIds: new Set([collection.id]),
            });

            const sources: string[] = [];
            const provisionalTargets: string[] = [];
            const plannedEntries = files.map((file) => {
                const rel = this.kd.lib.fs.getSafeRelativePath(file.path, {
                    asciiFilenames: collection.asciiFilenames === 1,
                });
                const oldFinal = path.join(resolvedOld, rel);
                const newFinal = path.join(resolvedNext, rel);
                if (file.status === "completed") {
                    sources.push(oldFinal);
                    provisionalTargets.push(newFinal);
                } else {
                    sources.push(...getAllFileTargetPaths(oldFinal));
                    provisionalTargets.push(...getAllFileTargetPaths(newFinal));
                }
                return { file, oldFinal, newFinal };
            });

            this.relocationPaths.reserve(
                collection.id,
                { savePaths: [resolvedNext], files: provisionalTargets },
                otherPersisted,
                resolvedNext,
                { savePaths: [resolvedOld], files: sources },
            );

            const moves: RelocationPlan["moves"] = [];
            const futureTargets: string[] = [];

            for (const { file, oldFinal, newFinal } of plannedEntries) {
                if (file.status === "completed") {
                    const move = await planRelocationMove(
                        oldFinal,
                        newFinal,
                        resolvedOld,
                        otherPersisted,
                    );
                    if (move) {
                        moves.push(move);
                        futureTargets.push(newFinal);
                    }
                    continue;
                }

                const oldArtifacts = getUnfinishedArtifactPaths(oldFinal);
                const newArtifacts = getUnfinishedArtifactPaths(newFinal);
                for (let index = 0; index < oldArtifacts.length; index += 1) {
                    const src = oldArtifacts[index]!;
                    const dest = newArtifacts[index]!;
                    const move = await planRelocationMove(src, dest, resolvedOld, otherPersisted);
                    if (move) {
                        moves.push(move);
                        futureTargets.push(dest);
                    }
                }
                futureTargets.push(...getAllFileTargetPaths(newFinal));
            }

            logContext.stage = "check-collisions";
            await assertNoTargetCollisions({
                futureTargets,
                otherUnfinishedTargets: new Set(otherPersisted.files.keys()),
                destBasePath: resolvedNext,
            });

            logContext.stage = "move-files";
            await fse.ensureDir(resolvedNext);
            const { movedCount } = await this.moveDownloadFiles(
                collection.id,
                { moves, oldSavePath: resolvedOld, destBasePath: resolvedNext },
                () => {
                    logContext.stage = "update-db";
                    this.repository.updateCollectionSavePath(collection.id, resolvedNext);
                },
            );
            logContext.movedCount = movedCount;
        } catch (error) {
            if (!this.pendingRelocations.has(collection.id)) {
                resume();
                try {
                    this.repository.recomputeCollectionStatus(collection.id);
                    await this.emitUpdate(collection.id);
                    await this.kd.service.transfer.refreshPowerSaveBlock();
                } catch (recoveryError) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:changeSavePath",
                        { stage: "recover-collection-state", collectionId: collection.id },
                        recoveryError,
                    );
                }
            }
            throw error;
        }

        resume();
        logContext.stage = "emit";
        await this.emitUpdate(collection.id);
        await this.kd.service.transfer.refreshPowerSaveBlock();
        return this.getEnrichedItem(collection.id);
    }

    private async changeBundleSavePath(
        bundle: DownloadBundleRow,
        resolvedNext: string,
        lockIds: readonly string[],
        logContext: Record<string, unknown>,
    ) {
        const resolvedOld = path.resolve(bundle.savePath);
        const tempDirName = getBundleTempDirName(bundle.id);
        const oldTempRoot = path.join(resolvedOld, tempDirName);
        const newTempRoot = path.join(resolvedNext, tempDirName);

        let activeChildIds = new Set<string>();
        let eventsSuppressed = false;
        let detachedCoordinator = false;

        try {
            if (
                isSameOrInside(
                    resolveClaimDirectory(resolvedNext),
                    resolveClaimDirectory(oldTempRoot),
                )
            ) {
                throw new Error("임시 작업 폴더 내부로는 저장 경로를 변경할 수 없습니다.");
            }
            logContext.stage = "await-finalization";
            while (this.bundleFinalizations.has(bundle.id)) {
                await this.bundleFinalizations.get(bundle.id);
            }

            const currentBundle = this.repository.getBundle(bundle.id);
            if (!currentBundle) {
                throw new Error("Download item not found.");
            }
            const children = this.repository.listBundleCollections(bundle.id);
            activeChildIds = new Set(
                children
                    .filter((child) => isActiveDownloadStatus(child.status))
                    .map((child) => child.id),
            );

            for (const lockId of lockIds) {
                this.relocationEventSuppressedIds.add(lockId);
            }
            eventsSuppressed = true;

            logContext.stage = "suspend";
            for (const child of children) {
                await this.scheduler.suspendCollection(child.id);
            }
            const existingCoordinator = this.reassemblyCoordinators.get(bundle.id);
            if (existingCoordinator) {
                await existingCoordinator.whenIdle();
                this.reassemblyCoordinators.delete(bundle.id);
                detachedCoordinator = true;
            }

            logContext.stage = "plan";
            const manifest = this.parseStoredManifest(bundle.id, currentBundle.manifestJson);
            if (!manifest) {
                throw new Error("확장 공유 매니페스트를 읽지 못했습니다.");
            }
            const asciiFilenames = children[0]?.asciiFilenames === 1;
            const splitRemoteIds = new Set(
                manifest.splitFiles.flatMap((file) =>
                    file.pieces.map((piece) => piece.remoteFileId),
                ),
            );
            const selectedSplitFiles = manifest.splitFiles.filter(
                (splitFile) =>
                    !manifest.selectedPaths || manifest.selectedPaths.includes(splitFile.path),
            );
            const pieceBySourceRemoteId = new Map<
                string,
                { collection: DownloadCollectionRow; file: DownloadFileRow }
            >();
            const plainEntries: Array<{
                child: DownloadCollectionRow;
                file: DownloadFileRow;
                displayRel: string;
            }> = [];
            for (const child of children) {
                for (const file of this.repository.listFiles(child.id)) {
                    pieceBySourceRemoteId.set(`${child.ordinal}\0${file.remoteId}`, {
                        collection: child,
                        file,
                    });
                    if (file.selected === 1 && !splitRemoteIds.has(file.remoteId)) {
                        plainEntries.push({
                            child,
                            file,
                            displayRel: this.kd.lib.fs.getSafeRelativePath(
                                toDisplayPath(file.path, manifest.renames),
                                { asciiFilenames: child.asciiFilenames === 1 },
                            ),
                        });
                    }
                }
            }

            const excludedCollectionIds = new Set(children.map((child) => child.id));
            const otherPersisted = this.collectPersistedPathClaim({
                excludedCollectionIds,
                excludedBundleId: bundle.id,
            });
            const sources: string[] = [];
            const provisionalTargets: string[] = [];
            for (const splitFile of selectedSplitFiles) {
                const safePath = this.kd.lib.fs.getSafeRelativePath(splitFile.path, {
                    asciiFilenames,
                });
                const newFinal = path.join(resolvedNext, safePath);
                sources.push(...getBundleSplitTargetPaths(path.join(resolvedOld, safePath)));
                provisionalTargets.push(...getBundleSplitTargetPaths(newFinal));
            }
            for (const entry of plainEntries) {
                sources.push(path.join(resolvedOld, entry.displayRel));
                provisionalTargets.push(path.join(resolvedNext, entry.displayRel));
            }
            this.relocationPaths.reserve(
                bundle.id,
                {
                    savePaths: [resolvedNext],
                    files: provisionalTargets,
                    exclusiveDirs: [newTempRoot],
                },
                otherPersisted,
                resolvedNext,
                { savePaths: [resolvedOld], files: sources, exclusiveDirs: [oldTempRoot] },
            );

            // Reject if the target already has a directory with this bundle's temp name, because
            // bundle finalization and removal call removeTree() on the entire temp root.
            if (await pathExists(newTempRoot)) {
                throw new Error(`선택한 폴더에 임시 작업 폴더가 이미 존재합니다: ${tempDirName}`);
            }

            const moves: RelocationPlan["moves"] = [];
            const futureTargets: string[] = [];
            const addedSrcKeys = new Set<string>();
            const addMoveIfExists = async (src: string, dest: string) => {
                const key = normalizeComparablePath(src);
                if (addedSrcKeys.has(key)) return;
                const move = await planRelocationMove(src, dest, resolvedOld, otherPersisted);
                if (!move) return;
                addedSrcKeys.add(key);
                moves.push(move);
                futureTargets.push(dest);
            };

            const pieceDiskPath = (sourceIndex: number, remoteFileId: string) => {
                const match = pieceBySourceRemoteId.get(`${sourceIndex}\0${remoteFileId}`);
                if (!match) return null;
                return path.join(
                    match.collection.savePath,
                    this.kd.lib.fs.getSafeRelativePath(match.file.path, {
                        asciiFilenames: match.collection.asciiFilenames === 1,
                    }),
                );
            };

            for (const splitFile of selectedSplitFiles) {
                const safePath = this.kd.lib.fs.getSafeRelativePath(splitFile.path, {
                    asciiFilenames,
                });
                const oldFinal = path.join(resolvedOld, safePath);
                const newFinal = path.join(resolvedNext, safePath);

                if (currentBundle.status === "completed") {
                    await addMoveIfExists(oldFinal, newFinal);
                    continue;
                }

                if (splitFile.pieces.length === 1) {
                    const piece = splitFile.pieces[0]!;
                    const match = pieceBySourceRemoteId.get(
                        `${piece.sourceIndex}\0${piece.remoteFileId}`,
                    );
                    const packPath = pieceDiskPath(piece.sourceIndex, piece.remoteFileId);
                    if (
                        match?.file.status === "completed" &&
                        packPath !== null &&
                        !(await pathExists(packPath)) &&
                        (await isVerifiedPublishedFile(oldFinal, splitFile.size, splitFile.sha256))
                    ) {
                        await addMoveIfExists(oldFinal, newFinal);
                    }
                } else {
                    const pieceStatuses = splitFile.pieces.map(
                        (piece) =>
                            pieceBySourceRemoteId.get(`${piece.sourceIndex}\0${piece.remoteFileId}`)
                                ?.file.status,
                    );
                    const allCompleted =
                        pieceStatuses.length > 0 &&
                        pieceStatuses.every((status) => status === "completed");
                    const anyCompleted = pieceStatuses.some((status) => status === "completed");
                    let allPiecesOnDisk = splitFile.pieces.length > 0;
                    for (const piece of splitFile.pieces) {
                        const diskPath = pieceDiskPath(piece.sourceIndex, piece.remoteFileId);
                        if (diskPath === null || !(await pathExists(diskPath))) {
                            allPiecesOnDisk = false;
                            break;
                        }
                    }
                    if (
                        allCompleted &&
                        !allPiecesOnDisk &&
                        !(await pathExists(`${oldFinal}.part`)) &&
                        (await isVerifiedPublishedFile(oldFinal, splitFile.size, splitFile.sha256))
                    ) {
                        await addMoveIfExists(oldFinal, newFinal);
                    }
                    if (anyCompleted && (await pathExists(`${oldFinal}.part.progress.json`))) {
                        // Move the reassembly data file and its progress sidecar as one unit; if
                        // either is protected by another download, addMoveIfExists rejects before
                        // DB commit so restore never sees an orphaned progress.json without .part.
                        await addMoveIfExists(`${oldFinal}.part`, `${newFinal}.part`);
                        await addMoveIfExists(
                            `${oldFinal}.part.progress.json`,
                            `${newFinal}.part.progress.json`,
                        );
                    }
                }

                futureTargets.push(...getBundleSplitTargetPaths(newFinal));
            }

            for (const entry of plainEntries) {
                const oldFinal = path.join(resolvedOld, entry.displayRel);
                const newFinal = path.join(resolvedNext, entry.displayRel);
                if (currentBundle.status === "completed") {
                    await addMoveIfExists(oldFinal, newFinal);
                    continue;
                }

                // Plain bundle files live under kdtmp until finalization; only treat oldFinal as
                // bundle-owned when the file is already completed and its kdtmp copy is gone (e.g.
                // an earlier partial finalization).
                const sourceInTemp = path.join(
                    entry.child.savePath,
                    this.kd.lib.fs.getSafeRelativePath(entry.file.path, {
                        asciiFilenames: entry.child.asciiFilenames === 1,
                    }),
                );
                if (
                    entry.file.status === "completed" &&
                    !(await pathExists(sourceInTemp)) &&
                    (await isVerifiedPublishedFile(oldFinal, entry.file.size))
                ) {
                    await addMoveIfExists(oldFinal, newFinal);
                }
                futureTargets.push(newFinal);
            }

            for (const src of await listFilesRecursive(oldTempRoot)) {
                const rel = path.relative(oldTempRoot, src);
                const dest = path.join(newTempRoot, rel);
                await addMoveIfExists(src, dest);
            }

            logContext.stage = "check-collisions";
            await assertNoTargetCollisions({
                futureTargets,
                otherUnfinishedTargets: new Set(otherPersisted.files.keys()),
                destBasePath: resolvedNext,
            });

            logContext.stage = "move-files";
            await fse.ensureDir(resolvedNext);
            const childSavePaths = children.map((child) => ({
                collectionId: child.id,
                savePath: path.join(resolvedNext, tempDirName, String(child.ordinal)),
            }));
            const { movedCount } = await this.moveDownloadFiles(
                bundle.id,
                { moves, oldSavePath: resolvedOld, destBasePath: resolvedNext },
                () => {
                    logContext.stage = "update-db";
                    this.repository.updateBundleSavePaths(bundle.id, resolvedNext, childSavePaths);
                },
            );
            logContext.movedCount = movedCount;

            if (
                (await pathExists(oldTempRoot)) &&
                (await listFilesRecursive(oldTempRoot)).length === 0
            ) {
                await removeTree(oldTempRoot).catch(() => undefined);
            }
        } catch (error) {
            if (eventsSuppressed && !this.pendingRelocations.has(bundle.id)) {
                try {
                    await this.resumeBundleAfterRelocation(
                        bundle.id,
                        activeChildIds,
                        detachedCoordinator,
                    );
                } catch (recoveryError) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:changeSavePath",
                        { stage: "recover-bundle-state", bundleId: bundle.id },
                        recoveryError,
                    );
                }
            }
            throw error;
        }

        logContext.stage = "resume-bundle";
        await this.resumeBundleAfterRelocation(bundle.id, activeChildIds, true, logContext);
        return this.getEnrichedItem(bundle.id);
    }

    private async resumeBundleAfterRelocation(
        bundleId: string,
        activeChildIds: ReadonlySet<string>,
        restoreCoordinator: boolean,
        logContext?: Record<string, unknown>,
    ) {
        const bundle = this.repository.getBundle(bundleId);
        const children = this.repository.listBundleCollections(bundleId);
        this.relocationEventSuppressedIds.delete(bundleId);
        for (const child of children) this.relocationEventSuppressedIds.delete(child.id);
        const failedChild = children.find(
            (child) => child.status === "error" || child.status === "expired",
        );
        for (const child of children) {
            const shouldSchedule =
                !failedChild &&
                activeChildIds.has(child.id) &&
                isActiveDownloadStatus(child.status);
            this.scheduler.resumeSuspendedCollection(child.id, shouldSchedule);
        }

        if (failedChild) {
            await this.handleCollectionUpdate(failedChild.id);
        } else if (bundle) {
            if (bundle.status !== "completed" && bundle.status !== "error") {
                if (restoreCoordinator) this.restoreReassemblyCoordinator(bundleId);
                if (
                    children.length > 0 &&
                    children.every((child) => child.status === "completed")
                ) {
                    if (logContext) logContext.stage = "finalize-bundle";
                    await this.finalizeDownloadBundle(bundleId);
                }
            }
            if (logContext) logContext.stage = "emit";
            await this.emitUpdate(bundleId);
        }
        await this.kd.service.transfer.refreshPowerSaveBlock();
    }

    private collectPersistedPathClaim(
        options: {
            excludedCollectionIds?: ReadonlySet<string>;
            excludedBundleId?: string;
            includeUnselected?: boolean;
        } = {},
    ): NormalizedPathClaim {
        const savePaths: string[] = [];
        const files: string[] = [];
        const exclusiveDirs: string[] = [];
        const excludedCollectionIds = options.excludedCollectionIds;

        for (const collection of this.repository.listStandaloneCollectionSavePaths()) {
            if (!excludedCollectionIds?.has(collection.id)) {
                savePaths.push(collection.savePath);
            }
        }

        const unfinishedTargets = options.includeUnselected
            ? this.repository.listUnfinishedFileTargets()
            : this.repository.listSelectedUnfinishedFileTargets();
        for (const target of unfinishedTargets) {
            if (excludedCollectionIds?.has(target.collectionId)) {
                continue;
            }
            const finalPath = path.join(
                target.savePath,
                this.kd.lib.fs.getSafeRelativePath(target.path, {
                    asciiFilenames: target.asciiFilenames === 1,
                }),
            );
            files.push(...getAllFileTargetPaths(finalPath));
        }

        for (const otherBundle of this.repository.listBundles()) {
            if (otherBundle.id === options.excludedBundleId) {
                continue;
            }
            savePaths.push(otherBundle.savePath);
            // Every bundle deletes its own kdtmp directory on remove(), even after completion.
            exclusiveDirs.push(
                path.join(path.resolve(otherBundle.savePath), getBundleTempDirName(otherBundle.id)),
            );
            if (otherBundle.status === "completed") {
                continue;
            }
            let manifest: StoredExtendedManifest;
            try {
                manifest = JSON.parse(otherBundle.manifestJson) as StoredExtendedManifest;
            } catch {
                continue;
            }
            const children = this.repository.listBundleCollections(otherBundle.id);
            const asciiFilenames = children[0]?.asciiFilenames === 1;
            const selectedPathSet = manifest.selectedPaths ? new Set(manifest.selectedPaths) : null;
            const splitRemoteIds = new Set(
                manifest.splitFiles.flatMap((file) =>
                    file.pieces.map((piece) => piece.remoteFileId),
                ),
            );
            for (const splitFile of manifest.splitFiles) {
                if (selectedPathSet && !selectedPathSet.has(splitFile.path)) {
                    continue;
                }
                const finalPath = path.join(
                    otherBundle.savePath,
                    this.kd.lib.fs.getSafeRelativePath(splitFile.path, { asciiFilenames }),
                );
                files.push(...getBundleSplitTargetPaths(finalPath));
            }
            for (const child of children) {
                for (const file of this.repository.listFiles(child.id)) {
                    if (file.selected !== 1 || splitRemoteIds.has(file.remoteId)) {
                        continue;
                    }
                    files.push(
                        path.join(
                            otherBundle.savePath,
                            this.kd.lib.fs.getSafeRelativePath(
                                toDisplayPath(file.path, manifest.renames),
                                { asciiFilenames: child.asciiFilenames === 1 },
                            ),
                        ),
                    );
                }
            }
        }

        return createNormalizedPathClaim({ savePaths, files, exclusiveDirs }, "persisted");
    }

    /**
     * Read a .kds share file.
     * - No payload: opens a trusted file picker and reads the selected path in main.
     * - `{ bytes }`: decodes caller-supplied contents (e.g. dropped File via preload).
     * Renderer-supplied filesystem paths are never accepted.
     */
    public async readShareFile(payload?: { bytes: Uint8Array }) {
        if (payload?.bytes) {
            return this.decodeShareFileBytes(payload.bytes);
        }

        const resolvedPath = (
            await showOpenDialog({
                title: "확장 공유 파일 선택",
                properties: ["openFile"],
                filters: KDS_FILTERS,
            })
        ).filePaths[0];
        if (!resolvedPath) {
            return null;
        }

        return withLoggedError(
            this.kd.logger,
            "DownloadService:readShareFile",
            {
                channel: "download:readShareFile",
                stage: "read",
                filePath: resolvedPath,
            },
            async () => {
                const stat = await fse.stat(resolvedPath);
                if (!stat.isFile()) {
                    throw new Error("확장 공유 파일이 아닙니다.");
                }
                if (stat.size > MAX_SHARE_FILE_BYTES) {
                    throw new Error("확장 공유 파일이 너무 큽니다.");
                }
                const bytes = await fse.readFile(resolvedPath);
                return this.decodeShareFileBuffer(bytes);
            },
        );
    }

    private async decodeShareFileBytes(bytes: Uint8Array) {
        return withLoggedError(
            this.kd.logger,
            "DownloadService:readShareFile",
            {
                channel: "download:readShareFile",
                stage: "decode-bytes",
                byteLength: bytes.byteLength,
            },
            async () => {
                if (bytes.byteLength > MAX_SHARE_FILE_BYTES) {
                    throw new Error("확장 공유 파일이 너무 큽니다.");
                }
                return this.decodeShareFileBuffer(Buffer.from(bytes));
            },
        );
    }

    private decodeShareFileBuffer(bytes: Buffer) {
        if (!isExtendedShareFile(bytes)) {
            throw new Error("유효한 .kds 파일이 아닙니다.");
        }
        return { shareInput: decodeExtendedShareFile(bytes) };
    }

    public async exportCollection(collectionId: string) {
        const collection = this.repository.getCollection(collectionId);
        if (!collection) {
            throw new Error("Download item not found.");
        }
        if (collection.provider === "direct") {
            throw new Error("Export is not supported for direct URL downloads.");
        }

        const payload = await withLoggedError(
            this.kd.logger,
            "DownloadService:exportCollection",
            {
                channel: "download:exportCollection",
                stage: "build",
                collectionId,
                collectionName: collection.name,
            },
            () => this.repository.buildTransferPayload(collectionId),
        );

        const saveResult = await showSaveDialog({
            title: "컬렉션 내보내기",
            defaultPath: `${collection.name || "collection"}.kdx`,
            filters: KDX_FILTERS,
        });
        if (saveResult.canceled || !saveResult.filePath) {
            return null;
        }

        const filePath = saveResult.filePath.endsWith(".kdx")
            ? saveResult.filePath
            : `${saveResult.filePath}.kdx`;

        await withLoggedError(
            this.kd.logger,
            "DownloadService:exportCollection",
            {
                channel: "download:exportCollection",
                stage: "write",
                collectionId,
                collectionName: collection.name,
                filePath,
            },
            async () => {
                const bytes = encodeDownloadTransfer(payload);
                // Reject a bad encode before writing so disk never gets an invalid .kdx.
                decodeDownloadTransfer(bytes);
                await fse.writeFile(filePath, bytes);
            },
        );

        return { filePath };
    }

    public async importCollection() {
        const openResult = await showOpenDialog({
            title: "컬렉션 가져오기",
            properties: ["openFile"],
            filters: KDX_FILTERS,
        });
        if (openResult.canceled || openResult.filePaths.length === 0) {
            return null;
        }
        const transferPath = openResult.filePaths[0];

        const payload = await withLoggedError(
            this.kd.logger,
            "DownloadService:importCollection",
            {
                channel: "download:importCollection",
                stage: "decode",
                transferPath,
            },
            async () => {
                if ((await fse.stat(transferPath)).size > MAX_DOWNLOAD_TRANSFER_COMPRESSED_BYTES) {
                    throw new Error("Transfer file is too large.");
                }
                return decodeDownloadTransfer(await fse.readFile(transferPath));
            },
        );

        const folderResult = await showOpenDialog({
            title: "저장 폴더 선택",
            properties: ["openDirectory", "createDirectory"],
            defaultPath: (await this.kd.setting.getDownloadSavePath()) || undefined,
        });
        if (folderResult.canceled || folderResult.filePaths.length === 0) {
            return null;
        }
        const basePath = folderResult.filePaths[0];

        const createCollectionSubfolder = await this.kd.setting.get(
            "general.createCollectionSubfolder",
        );
        const startPaused = await this.kd.setting.get("transfer.startTransfersPaused");
        const asciiFilenames = payload.collection.asciiFilenames;
        const savePath = shouldCreateCollectionSubfolder(
            payload.collection.tree,
            payload.collection.name,
            createCollectionSubfolder,
        )
            ? path.join(
                  basePath,
                  this.kd.lib.fs.sanitizeDownloadPathSegment(payload.collection.name, {
                      asciiFilenames,
                      sanitizeString: " ",
                  }),
              )
            : basePath;

        const collectionId = await withLoggedError(
            this.kd.logger,
            "DownloadService:importCollection",
            {
                channel: "download:importCollection",
                stage: "insert",
                transferPath,
                savePath,
                collectionName: payload.collection.name,
                shareId: payload.collection.shareId,
            },
            () => {
                if (this.relocationPaths.hasReservations()) {
                    const targetFiles = payload.files
                        .filter((file) => file.selected && file.status !== "completed")
                        .flatMap((file) =>
                            getAllFileTargetPaths(
                                path.join(
                                    savePath,
                                    this.kd.lib.fs.getSafeRelativePath(normalizePath(file.path), {
                                        asciiFilenames,
                                    }),
                                ),
                            ),
                        );
                    this.relocationPaths.assertNoConflict(
                        { savePaths: [savePath], files: targetFiles },
                        savePath,
                        "create",
                    );
                }
                return this.repository.insertImportedDownload(payload, savePath, startPaused);
            },
        );

        await this.emitUpdate(collectionId);
        const imported = this.repository.getCollection(collectionId);
        if (imported?.status === "queued") {
            this.scheduler.requestSchedule();
        }
        void this.kd.setting.set("general.lastDownloadPath", basePath);
        return this.getEnrichedItem(collectionId);
    }

    private async cleanupOrphanPartFiles() {
        const collections = this.kd.lib.db.all<DownloadCollectionRow>(
            `SELECT "id",
                    "share_id" AS "shareId",
                    "source_url" AS "sourceUrl",
                    "password_plain" AS "passwordPlain",
                    "name",
                    "root_id" AS "rootId",
                    "segment_size" AS "segmentSize",
                    "expires",
                    "tree_json" AS "treeJson",
                    "save_path" AS "savePath",
                    "status",
                    "created_at" AS "createdAt",
                    "updated_at" AS "updatedAt",
                    "elapsed_ms" AS "elapsedMs",
                    "error",
                    "ascii_filenames" AS "asciiFilenames"
             FROM "download_collection"`,
        );

        // Save paths are often shared folders like ~/Downloads (possibly shared by several
        // collections), so only remove exact paths derived from finished files, and never one
        // that an unfinished file in any collection still writes to.
        const activePartPaths = new Set<string>();
        for (const { plan } of this.pendingRelocations.values()) {
            for (const move of plan.moves) {
                activePartPaths.add(move.src);
                activePartPaths.add(move.dest);
            }
        }
        const candidates: Array<{ collectionId: string; fileId: string; target: string }> = [];
        for (const collection of collections) {
            for (const file of this.repository.listFiles(collection.id)) {
                const partPath = this.getPartPath(collection, file);
                const finished = file.selected !== 1 || file.status === "completed";
                for (const target of [partPath, getStagingPartPath(partPath)]) {
                    if (finished)
                        candidates.push({ collectionId: collection.id, fileId: file.id, target });
                    else activePartPaths.add(target);
                }
            }
        }

        // One readdir per directory instead of a stat per file keeps large histories from
        // delaying startup; this runs before the main window is created.
        const candidatesByDir = groupBy(
            candidates.filter((candidate) => !activePartPaths.has(candidate.target)),
            (candidate) => path.dirname(candidate.target),
        );
        for (const [dir, dirCandidates] of Object.entries(candidatesByDir)) {
            const entries = await fse.readdir(dir).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:cleanupOrphanPartFiles",
                        { dir },
                        error,
                    );
                }
                return [];
            });
            if (entries.length === 0) continue;
            const present = new Set(entries);
            for (const candidate of dirCandidates) {
                if (!present.has(path.basename(candidate.target))) continue;
                try {
                    await fse.remove(candidate.target);
                    await PartFileWriter.removeSidecar(candidate.target);
                } catch (error) {
                    logCaughtError(
                        this.kd.logger,
                        "DownloadService:cleanupOrphanPartFiles",
                        candidate,
                        error,
                    );
                }
            }
        }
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

    private getEnrichedItem(collectionId: string) {
        const item = this.repository.getItem(collectionId);
        return item ? this.enrichItem(item) : null;
    }

    private enrichItem(item: DownloadItem, options: { sampleSpeeds?: boolean } = {}): DownloadItem {
        const pending = this.pendingRelocations.get(item.id);
        if (pending) return { ...item, status: "error", error: pending.message };
        const isBundle = item.collection.provider === "extended";
        const subCollectionIds = isBundle
            ? this.repository.listBundleCollections(item.id).map((c) => c.id)
            : [];
        const requestPoolUsage = this.kd.service.transfer.getRequestPoolUsageSum(
            "download",
            requestPoolProviderId(item.collection.provider),
            isBundle ? subCollectionIds : [item.id],
        );
        const progress: Record<string, FileProgress> = {};

        for (const [path, fileProgress] of Object.entries(item.progress)) {
            const physicalFileId = fileProgress.fileId.split("::", 1)[0];
            const snapshot =
                options.sampleSpeeds && fileProgress.status === "downloading"
                    ? this.metrics.sampleFile(physicalFileId, fileProgress.downloaded)
                    : this.metrics.getFileSnapshot(physicalFileId, fileProgress.downloaded);
            const liveDownloaded = Math.min(fileProgress.size, snapshot.liveDownloaded);
            const downloaded =
                fileProgress.status === "downloading" && fileProgress.size > 0
                    ? Math.min(liveDownloaded, Math.floor(fileProgress.size * 0.99))
                    : liveDownloaded;
            const speedBps =
                fileProgress.status === "downloading" &&
                liveDownloaded < fileProgress.size &&
                snapshot.speedBps > 0
                    ? snapshot.speedBps
                    : undefined;
            progress[path] = {
                ...fileProgress,
                downloaded,
                speedBps,
            };
        }

        const elapsedMs = this.scheduler.getCollectionElapsedMs(item.id);
        const sampleSpeeds = item.status === "downloading" && options.sampleSpeeds;
        let collectionSpeedBps: number;
        if (isBundle) {
            collectionSpeedBps = sampleSpeeds
                ? this.metrics.sampleBundle(item.id, subCollectionIds)
                : this.metrics.getBundleSnapshot(item.id, subCollectionIds).speedBps;
        } else {
            collectionSpeedBps = sampleSpeeds
                ? this.metrics.sampleCollection(item.id)
                : this.metrics.getCollectionSnapshot(item.id).speedBps;
        }
        if (item.status !== "downloading") {
            if (isBundle) {
                this.metrics.clearBundle(item.id);
            } else {
                this.metrics.clearCollection(item.id);
            }
        }

        const activeTransferredBytes = isBundle
            ? this.metrics.getBundleSnapshot(item.id, subCollectionIds).activeTransferredBytes
            : this.metrics.getCollectionSnapshot(item.id).activeTransferredBytes;

        return {
            ...item,
            progress,
            summary: {
                ...item.summary,
                transferredBytes: Math.min(
                    item.summary.totalBytes,
                    item.summary.transferredBytes + activeTransferredBytes,
                ),
            },
            speedBps:
                item.status === "downloading" && collectionSpeedBps > 0
                    ? collectionSpeedBps
                    : undefined,
            elapsedMs,
            requestPoolUsage,
        };
    }

    private async emitProgressUpdate(
        collectionId: string,
        fileIds: Set<string>,
        usageDirty: boolean,
    ) {
        if (fileIds.size === 0 && !usageDirty) {
            return;
        }
        const collection = this.repository.getCollection(collectionId);
        if (!collection) {
            return;
        }
        await this.emitUpdate(collection.bundleId ?? collectionId, { sampleSpeeds: true });
    }

    private async emitUpdate(collectionId?: string, options: { sampleSpeeds?: boolean } = {}) {
        if (collectionId) {
            const item = this.repository.getItem(collectionId);
            if (item) {
                this.publisher.publish(this.enrichItem(item, options));
            }
            this.kd.service.transfer.syncMainWindowProgressBar();
            return;
        }

        for (const item of this.repository.listItems()) {
            this.publisher.publish(this.enrichItem(item, options));
        }
        this.kd.service.transfer.syncMainWindowProgressBar();
    }

    private async emitRemoved(id: string) {
        this.publisher.remove(id);
        this.kd.service.transfer.syncMainWindowProgressBar();
    }

    private async handleCollectionUpdate(collectionId: string) {
        const bundle = this.repository.getBundleByCollection(collectionId);
        if (
            this.relocationEventSuppressedIds.has(collectionId) ||
            (bundle && this.relocationEventSuppressedIds.has(bundle.id))
        ) {
            return;
        }
        if (!bundle) {
            await this.emitUpdate(collectionId);
            return;
        }
        const collections = this.repository.listBundleCollections(bundle.id);
        const failed = collections.find(
            (collection) => collection.status === "error" || collection.status === "expired",
        );
        if (failed) {
            for (const collection of collections) {
                if (
                    collection.id === failed.id ||
                    collection.status === "completed" ||
                    collection.status === "paused"
                ) {
                    continue;
                }
                this.scheduler.pauseCollection(collection.id);
                this.repository.pauseCollection(collection.id);
            }
            this.repository.markBundleStatus(bundle.id, "error", failed.error);
            const coordinator = this.reassemblyCoordinators.get(bundle.id);
            if (coordinator) {
                await coordinator.teardown();
                this.reassemblyCoordinators.delete(bundle.id);
            }
        } else if (
            collections.length > 0 &&
            collections.every((collection) => collection.status === "completed")
        ) {
            await this.finalizeDownloadBundle(bundle.id);
        }
        await this.emitUpdate(bundle.id);
    }

    private createReassemblyCoordinator(
        bundleId: string,
        manifest: StoredExtendedManifest,
        options?: { restore?: boolean; completedPieces?: ReadonlySet<string> },
    ) {
        const bundle = this.repository.getBundle(bundleId);
        if (!bundle) return;
        const collections = this.repository.listBundleCollections(bundleId);
        if (collections.length === 0) return;
        const coordinator = new BundleReassemblyCoordinator(
            this.kd,
            bundleId,
            bundle.savePath,
            manifest,
            collections,
            (piece) => this.resolvePieceFilePath(bundleId, piece),
            options,
        );
        if (coordinator.hasManagedFiles()) {
            this.reassemblyCoordinators.set(bundleId, coordinator);
        }
    }

    private parseStoredManifest(
        bundleId: string,
        manifestJson: string,
    ): StoredExtendedManifest | null {
        try {
            return JSON.parse(manifestJson) as StoredExtendedManifest;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.kd.logger.error(
                {
                    action: "bundle-manifest-parse",
                    bundleId,
                    stage: "parse-manifest",
                    message,
                },
                "DownloadService:parseStoredManifest",
            );
            this.repository.markBundleStatus(bundleId, "error", message);
            void this.emitUpdate(bundleId);
            return null;
        }
    }

    private restoreReassemblyCoordinator(bundleId: string) {
        const bundle = this.repository.getBundle(bundleId);
        if (!bundle) return;
        const manifest = this.parseStoredManifest(bundleId, bundle.manifestJson);
        if (!manifest) return;
        const collections = this.repository.listBundleCollections(bundleId);
        const completedFiles: Array<{ collectionId: string; remoteId: string }> = [];
        const completedPieces = new Set<string>();
        for (const collection of collections) {
            for (const file of this.repository.listFiles(collection.id)) {
                if (file.status === "completed") {
                    completedPieces.add(`${collection.ordinal}:${file.remoteId}`);
                    completedFiles.push({ collectionId: collection.id, remoteId: file.remoteId });
                }
            }
        }
        this.createReassemblyCoordinator(bundleId, manifest, { restore: true, completedPieces });
        const coordinator = this.reassemblyCoordinators.get(bundleId);
        if (!coordinator) return;
        for (const { collectionId, remoteId } of completedFiles) {
            if (coordinator.isPieceManaged(collectionId, remoteId)) {
                this.runPieceFileSettled(bundleId, coordinator, collectionId, remoteId);
            }
        }
    }

    private resolvePieceFilePath(
        bundleId: string,
        piece: { sourceIndex: number; remoteFileId: string },
    ): string | null {
        const bundle = this.repository.getBundle(bundleId);
        if (!bundle) return null;
        const collections = this.repository.listBundleCollections(bundleId);
        const collection = collections.find((c) => c.ordinal === piece.sourceIndex);
        if (!collection) return null;
        const file = this.repository
            .listFiles(collection.id)
            .find((candidate) => candidate.remoteId === piece.remoteFileId);
        if (!file) return null;
        return path.join(
            collection.savePath,
            this.kd.lib.fs.getSafeRelativePath(file.path, {
                asciiFilenames: collection.asciiFilenames === 1,
            }),
        );
    }

    private handleFileFinalized(collection: DownloadCollectionRow, file: DownloadFileRow) {
        if (!collection.bundleId || this.relocationEventSuppressedIds.has(collection.bundleId))
            return;
        const coordinator = this.reassemblyCoordinators.get(collection.bundleId);
        if (!coordinator) return;
        if (!coordinator.isPieceManaged(collection.id, file.remoteId)) return;
        this.runPieceFileSettled(collection.bundleId, coordinator, collection.id, file.remoteId);
    }

    private runPieceFileSettled(
        bundleId: string,
        coordinator: BundleReassemblyCoordinator,
        collectionId: string,
        remoteId: string,
    ) {
        void coordinator
            .onPieceFileSettled(collectionId, remoteId)
            .then((result) => {
                if (result.publishedPaths.length > 0) {
                    void this.emitUpdate(bundleId);
                }
            })
            .catch(async (error) => {
                this.kd.logger.error(
                    {
                        action: "bundle-reassembly",
                        bundleId,
                        message: error instanceof Error ? error.message : String(error),
                    },
                    "DownloadService:runPieceFileSettled",
                );
                await coordinator.teardown();
                this.reassemblyCoordinators.delete(bundleId);
                this.repository.markBundleStatus(
                    bundleId,
                    "error",
                    error instanceof Error ? error.message : String(error),
                );
                void this.emitUpdate(bundleId);
            })
            .catch((error) => {
                this.kd.logger.error(
                    {
                        action: "bundle-reassembly-cleanup",
                        bundleId,
                        message: error instanceof Error ? error.message : String(error),
                    },
                    "DownloadService:runPieceFileSettled",
                );
            });
    }

    private finalizeDownloadBundle(bundleId: string) {
        // Startup restore, collection completion and resume can all trigger finalize; running
        // twice concurrently would write the same reassembled .part files.
        const inFlight = this.bundleFinalizations.get(bundleId);
        if (inFlight) return inFlight;
        const finalization = this.runBundleFinalization(bundleId).finally(() => {
            this.bundleFinalizations.delete(bundleId);
        });
        this.bundleFinalizations.set(bundleId, finalization);
        return finalization;
    }

    private async runBundleFinalization(bundleId: string) {
        const bundle = this.repository.getBundle(bundleId);
        if (!bundle || bundle.status === "completed") return;
        const collections = this.repository.listBundleCollections(bundle.id);
        const manifest = this.parseStoredManifest(bundle.id, bundle.manifestJson);
        if (!manifest) return;
        const collectionByOrdinal = new Map(
            collections.map((collection) => [collection.ordinal, collection]),
        );
        const splitRemoteIds = new Set(
            manifest.splitFiles.flatMap((file) => file.pieces.map((piece) => piece.remoteFileId)),
        );
        const filesByCollectionId = new Map<string, DownloadFileRow[]>();
        const fileByCollectionRemoteId = new Map<string, DownloadFileRow>();
        for (const file of this.repository.listBundleFiles(bundle.id)) {
            const files = filesByCollectionId.get(file.collectionId);
            if (files) files.push(file);
            else filesByCollectionId.set(file.collectionId, [file]);
            fileByCollectionRemoteId.set(`${file.collectionId}\0${file.remoteId}`, file);
        }
        let coordinator = this.reassemblyCoordinators.get(bundle.id);
        if (!coordinator && manifest.splitFiles.length > 0) {
            this.restoreReassemblyCoordinator(bundle.id);
            coordinator = this.reassemblyCoordinators.get(bundle.id);
        }
        const managedSplitPaths = coordinator?.getManagedSplitPaths() ?? new Set<string>();

        try {
            // Wait for any in-flight incremental reassembly to finish before
            // touching the bundle temp dir, so the coordinator's .part files
            // are not deleted mid-append.
            if (coordinator) {
                await coordinator.whenIdle();
                // whenIdle() swallows flush failures, so an unpublished managed file means
                // incremental reassembly failed and the remaining pieces must be kept.
                if (!coordinator.isComplete()) {
                    throw new Error("분할 파일 재조립이 완료되지 않았습니다.");
                }
            }

            for (const splitFile of manifest.splitFiles) {
                if (manifest.selectedPaths && !manifest.selectedPaths.includes(splitFile.path)) {
                    continue;
                }
                if (managedSplitPaths.has(splitFile.path)) continue;
                const pieces = splitFile.pieces.toSorted(
                    (left, right) => left.offset - right.offset,
                );
                const selected = pieces.every((piece) => {
                    const collection = collectionByOrdinal.get(piece.sourceIndex);
                    if (!collection) return false;
                    return (
                        fileByCollectionRemoteId.get(`${collection.id}\0${piece.remoteFileId}`)
                            ?.selected === 1
                    );
                });
                if (!selected) continue;

                const safePath = this.kd.lib.fs.getSafeRelativePath(splitFile.path, {
                    asciiFilenames: collections[0]?.asciiFilenames === 1,
                });
                const finalPath = path.join(bundle.savePath, safePath);
                const partPath = path.join(
                    bundle.savePath,
                    getBundleTempDirName(bundle.id),
                    "reassembled",
                    `${safePath}.part`,
                );
                await reassembleExtendedFile({
                    pieces: pieces.map((piece) => {
                        const collection = collectionByOrdinal.get(piece.sourceIndex);
                        const file = collection
                            ? fileByCollectionRemoteId.get(
                                  `${collection.id}\0${piece.remoteFileId}`,
                              )
                            : undefined;
                        if (!collection || !file) {
                            throw new Error(`분할 파일 조각을 찾을 수 없습니다: ${splitFile.path}`);
                        }
                        return {
                            path: path.join(
                                collection.savePath,
                                this.kd.lib.fs.getSafeRelativePath(file.path, {
                                    asciiFilenames: collection.asciiFilenames === 1,
                                }),
                            ),
                            offset: piece.offset,
                            size: piece.length,
                            sourceOffset: piece.remoteOffset ?? 0,
                        };
                    }),
                    partPath,
                    finalPath,
                    expectedSize: splitFile.size,
                    expectedSha256: splitFile.sha256,
                });
            }

            for (const collection of collections) {
                for (const file of filesByCollectionId.get(collection.id) ?? []) {
                    if (file.selected !== 1 || splitRemoteIds.has(file.remoteId)) continue;
                    const relativePath = this.kd.lib.fs.getSafeRelativePath(
                        toDisplayPath(file.path, manifest.renames),
                        {
                            asciiFilenames: collection.asciiFilenames === 1,
                        },
                    );
                    const sourcePath = path.join(
                        collection.savePath,
                        this.kd.lib.fs.getSafeRelativePath(file.path, {
                            asciiFilenames: collection.asciiFilenames === 1,
                        }),
                    );
                    const finalPath = path.join(bundle.savePath, relativePath);
                    if (!(await pathExists(sourcePath))) {
                        const finalStat = await statOrNull(finalPath);
                        if (finalStat?.size === file.size) continue;
                        throw new Error(`완료된 파일을 찾을 수 없습니다: ${file.path}`);
                    }
                    await moveFileOverwrite(sourcePath, finalPath);
                }
            }
            await removeTree(path.join(bundle.savePath, getBundleTempDirName(bundle.id)));
            this.reassemblyCoordinators.delete(bundle.id);
            this.repository.markBundleStatus(bundle.id, "completed");
        } catch (error) {
            logCaughtError(
                this.kd.logger,
                "DownloadService:finalizeDownloadBundle",
                {
                    action: "bundle-finalize",
                    bundleId: bundle.id,
                    bundleName: bundle.name,
                    savePath: bundle.savePath,
                    managedSplitPaths: managedSplitPaths.size,
                },
                error,
            );
            this.repository.markBundleStatus(bundle.id, "error", toErrorMessage(error));
        }
    }

    private listLogicalBundleFiles(bundleId: string, fileId: string) {
        const target = this.repository.getFile(fileId.split("::extended::", 1)[0]);
        if (!target) return [];
        const bundle = this.repository.getBundle(bundleId);
        if (!bundle) return [];
        const manifest = this.parseStoredManifest(bundleId, bundle.manifestJson);
        if (!manifest) return [];
        const split = manifest.splitFiles.find((file) =>
            file.pieces.some((piece) => piece.remoteFileId === target.remoteId),
        );
        const splitIds = split ? new Set(split.pieces.map((piece) => piece.remoteFileId)) : null;
        return this.repository
            .listBundleCollections(bundle.id)
            .flatMap((collection) => this.repository.listFiles(collection.id))
            .filter((file) => (splitIds ? splitIds.has(file.remoteId) : file.path === target.path));
    }
}

function isActiveDownloadStatus(status: DownloadCollectionRow["status"]) {
    return status === "queued" || status === "downloading" || status === "inflating";
}

async function isVerifiedPublishedFile(
    filePath: string,
    expectedSize: number,
    expectedSha256?: string,
) {
    const stat = await statOrNull(filePath);
    if (!stat || !stat.isFile() || stat.size !== expectedSize) {
        return false;
    }
    if (!expectedSha256) {
        return true;
    }
    const hash = createHash("sha256");
    for await (const chunk of originalFs.createReadStream(filePath)) {
        hash.update(chunk);
    }
    return hash.digest("hex") === expectedSha256;
}

function megaQuotaResumeTime(pauseReasonJson: string | null) {
    const reason = parsePauseReason(pauseReasonJson);
    return reason && getAutoResumeTime(reason);
}

function requestPoolProviderId(provider: DownloadProvider | undefined) {
    if (provider === "transfer") {
        return "transfer-it-download" satisfies TransferProviderRequestId;
    }
    if (provider === "mega") {
        return "mega-download" satisfies TransferProviderRequestId;
    }
    if (provider === "workupload") {
        return "workupload-download" satisfies TransferProviderRequestId;
    }
    if (provider === "direct") {
        return "direct-download" satisfies TransferProviderRequestId;
    }
    return "kiosk-download" satisfies TransferProviderRequestId;
}

const DIRECT_HEADER_LABELS = {
    referer: "Referer",
    cookie: "Cookie",
    userAgent: "User-Agent",
} as const satisfies Record<keyof DirectRequestHeaders, string>;

/**
 * Validates and trims renderer-supplied headers. HTTP header values must be ASCII bytes,
 * so a Referer is normalized through URL parsing (which percent-encodes Hangul) and any
 * other non-ASCII or control character is rejected up front.
 */
function normalizeDirectRequestHeaders(
    headers: DirectRequestHeaders | undefined,
): { headers: DirectRequestHeaders | undefined } | { error: string } {
    const normalized: DirectRequestHeaders = {};
    for (const [key, label] of Object.entries(DIRECT_HEADER_LABELS) as [
        keyof DirectRequestHeaders,
        string,
    ][]) {
        const raw: unknown = headers?.[key];
        if (raw === undefined || raw === null) {
            continue;
        }
        if (typeof raw !== "string") {
            return { error: `요청 헤더 ${label} 값이 올바르지 않습니다.` };
        }
        const trimmed = raw.trim();
        if (!trimmed) {
            continue;
        }
        if (trimmed.length > MAX_DIRECT_HEADER_VALUE_LENGTH) {
            return { error: `요청 헤더 ${label} 값이 너무 깁니다.` };
        }
        const value = key === "referer" ? normalizeReferer(trimmed) : trimmed;
        if (value === null) {
            return { error: "Referer는 http(s) 주소여야 합니다." };
        }
        if (/[^\t\x20-\x7e]/.test(value)) {
            return {
                error: `요청 헤더 ${label}에는 줄바꿈이나 한글 같은 비ASCII 문자를 넣을 수 없습니다.`,
            };
        }
        normalized[key] = value;
    }
    return { headers: Object.keys(normalized).length > 0 ? normalized : undefined };
}

function normalizeReferer(value: string) {
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch {
        return null;
    }
}

function resolveCreateRequestHeaders(
    edited: DirectRequestHeaders | undefined,
    prepared: DirectRequestHeaders | undefined,
) {
    if (edited === undefined) {
        return prepared;
    }
    const normalized = normalizeDirectRequestHeaders(edited);
    if ("error" in normalized) {
        throw new Error(normalized.error);
    }
    return normalized.headers;
}

function validateDraftTreeMutation(
    tree: Collection["tree"],
    selectedPaths: string[],
    renames: Record<string, string>,
) {
    const originalPaths = new Set<string>();
    const collectOriginalPaths = (dir: Collection["tree"], prefix: string) => {
        for (const entry of dir.entries) {
            const originalPath = prefix ? `${prefix}/${entry.node.name}` : entry.node.name;
            originalPaths.add(originalPath);
            if (entry.kind === "dir") {
                collectOriginalPaths(entry.node as Collection["tree"], originalPath);
            } else if (entry.kind === "zip" && (entry.node as ZipNode).entries) {
                const zip = entry.node as ZipNode;
                collectOriginalPaths(
                    { type: "dir", id: zip.id, name: "", entries: zip.entries ?? [] },
                    originalPath,
                );
            }
        }
    };
    collectOriginalPaths(tree, "");

    for (const [originalPath, name] of Object.entries(renames)) {
        if (!originalPaths.has(originalPath)) {
            throw new Error(`Rename target is not part of the prepared draft: ${originalPath}`);
        }
        const error = validateNodeName(name);
        if (error) {
            throw new Error(error);
        }
    }

    const renamed = applyRenamesToTree(tree, renames);
    const selectablePaths = new Set<string>();
    const validateRenamedTree = (dir: Collection["tree"], prefix: string) => {
        const siblingNames = new Set<string>();
        for (const entry of dir.entries) {
            const key = entry.node.name.toLowerCase();
            if (siblingNames.has(key)) {
                throw new Error(`Renamed entries collide in ${prefix || "the collection root"}.`);
            }
            siblingNames.add(key);
            const displayPath = prefix ? `${prefix}/${entry.node.name}` : entry.node.name;
            selectablePaths.add(displayPath);
            if (entry.kind === "dir") {
                validateRenamedTree(entry.node as Collection["tree"], displayPath);
            } else if (entry.kind === "zip" && (entry.node as ZipNode).entries) {
                const zip = entry.node as ZipNode;
                validateRenamedTree(
                    { type: "dir", id: zip.id, name: "", entries: zip.entries ?? [] },
                    displayPath,
                );
            }
        }
    };
    validateRenamedTree(renamed, "");

    if (selectedPaths.length === 0) {
        throw new Error("No files selected.");
    }
    for (const selectedPath of selectedPaths) {
        if (!selectablePaths.has(selectedPath)) {
            throw new Error(`Selected path is not part of the prepared draft: ${selectedPath}`);
        }
    }
    return renamed;
}

function flattenRemoteFiles(
    dir: Collection["tree"],
    prefix: string[] = [],
): Array<{ remoteId: string; path: string; name: string; size: number }> {
    return dir.entries.flatMap((entry) => {
        if (entry.kind === "dir") {
            return flattenRemoteFiles(entry.node as Collection["tree"], [
                ...prefix,
                entry.node.name,
            ]);
        }
        const node = entry.node as { id: string; name: string; size: number };
        return [
            {
                remoteId: node.id,
                path: [...prefix, node.name].join("/"),
                name: node.name,
                size: node.size,
            },
        ];
    });
}
