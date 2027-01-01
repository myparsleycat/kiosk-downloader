export type { IpcHandlers } from "./types.gen";

import type { AppSettings, SettingKey } from "./settings";
import type { DownloadProvider } from "./share-url";
import type { UpdaterStatus } from "./updater";

export interface AppStatus {
    version: string;
    isPackaged: boolean;
    isPortable: boolean;
    isDev: boolean;
    platform: NodeJS.Platform;
}

export interface ProxySettings {
    type: "disabled" | "https" | "socks5";
    host?: string;
    port?: string;
    requiresAuth?: boolean;
    username?: string;
    password?: string;
}

interface ToastData {
    description?: string;
    variant?: "error";
}

export interface TitleBarOverlaySyncOptions {
    symbolColor: string;
}

export interface ZipEntryMeta {
    path: string;
    offset: number;
    compressedSize: number;
    uncompressedSize: number;
    compressionMethod: number;
    encrypted: boolean;
}

export interface FileNode {
    type: "file";
    id: string;
    name: string;
    size: number;
    zipEntry?: ZipEntryMeta;
}

export interface DirNode {
    type: "dir";
    id: string;
    name: string;
    entries: TreeEntry[];
}

export interface ZipNode {
    type: "zip";
    id: string;
    name: string;
    size: number;
    entries: TreeEntry[] | null;
}

export interface TreeEntry {
    kind: "dir" | "file" | "zip";
    node: DirNode | FileNode | ZipNode;
}

export type CollectionTree = DirNode;

export type { DownloadProvider };

export interface DirectRequestHeaders {
    referer?: string;
    cookie?: string;
    userAgent?: string;
}

export type TransferControl = "pause" | "stop";

export interface Collection {
    shareId: string;
    name: string;
    expires: number;
    segmentSize: number;
    passwordProtected: boolean;
    tree: CollectionTree;
    provider?: DownloadProvider;
    resource?: "file" | "archive";
}

export type DownloadStatus =
    | "queued"
    | "downloading"
    | "inflating"
    | "paused"
    | "completed"
    | "error"
    | "expired";

export type FileDownloadStatus =
    | "pending"
    | "downloading"
    | "inflating"
    | "paused"
    | "completed"
    | "error";

export type ChunkDownloadStatus = "pending" | "downloading" | "completed" | "error";

export interface FileProgress {
    fileId: string;
    path: string;
    status: FileDownloadStatus;
    downloaded: number;
    size: number;
    selected: boolean;
    completedElsewhere?: boolean;
    speedBps?: number;
    error?: string;
    transferControl?: TransferControl;
}

export interface TransferProgressSummary {
    transferredBytes: number;
    totalBytes: number;
    completedFiles: number;
    totalFiles: number;
}

export interface RequestPoolUsage {
    inFlight: number;
    pending: number;
    /** Concurrent request limit learned for the server host, shared by all its collections. */
    limit?: number;
}

export interface TransferListSnapshot<T> {
    revision: number;
    items: T[];
}

export interface TransferItemShape {
    id: string;
    progress: Record<string, unknown>;
}

export interface TransferItemPatch<T extends TransferItemShape> {
    /** A key whose value is undefined clears that optional field; structured clone keeps the key. */
    fields: Partial<Omit<T, "id" | "progress">>;
    progress?: Record<string, T["progress"][string]>;
    removedProgress?: string[];
}

export type TransferItemChange<T extends TransferItemShape> = { revision: number; id: string } & (
    | { kind: "upsert"; item: T }
    | { kind: "patch"; patch: TransferItemPatch<T> }
    | { kind: "remove" }
);

export type DownloadPauseReason = {
    kind: "megaQuota";
    /** ms epoch */
    pausedAt: number;
    /** ms epoch when the quota is available again; null when the server did not say. */
    resumeAt: number | null;
};

export interface DownloadItem {
    id: string;
    collection: Collection;
    savePath: string;
    progress: Record<string, FileProgress>;
    summary: TransferProgressSummary;
    status: DownloadStatus;
    speedBps?: number;
    elapsedMs?: number;
    createdAt: number;
    updatedAt: number;
    error?: string;
    pauseReason?: DownloadPauseReason;
    transferControl?: TransferControl;
    requestPoolUsage?: RequestPoolUsage;
}

export type DownloadFilter = "all" | "active" | "completed";

export type UploadStatus = "queued" | "uploading" | "paused" | "completed" | "error" | "expired";

export type UploadMode = "standard" | "integrated" | "compatible";

export type UploadPhase = "initializing" | "uploading" | "completed";

export type FileUploadStatus = "pending" | "uploading" | "paused" | "completed" | "error";

export type UploadChunkStatus = "pending" | "uploading" | "completed" | "error";

export const MAX_UPLOAD_FILES = 1000;

/** Absolute filesystem paths stay in main; this is display / selection only. */
export interface UploadTreeFile {
    path: string;
    name: string;
    size: number;
    sourceMtimeMs: number;
}

export interface ExpandPathsResult {
    files: UploadTreeFile[];
    truncated: boolean;
}

export interface UploadOptions {
    name: string;
    description: string;
    password: string;
    expires: number;
}

export interface UploadFileProgress {
    fileId: string;
    path: string;
    status: FileUploadStatus;
    uploaded: number;
    size: number;
    speedBps?: number;
    error?: string;
}

export interface UploadItem {
    id: string;
    name: string;
    description: string;
    passwordProtected: boolean;
    expires: number;
    shareLink: string | null;
    tree: CollectionTree;
    progress: Record<string, UploadFileProgress>;
    summary: TransferProgressSummary;
    status: UploadStatus;
    speedBps?: number;
    elapsedMs?: number;
    createdAt: number;
    updatedAt: number;
    error?: string;
    mode?: UploadMode;
    phase?: UploadPhase;
    physicalCollectionCount?: number;
    initializedCollectionCount?: number;
    shareValue?: string | null;
    shareKind?: "url" | "extended" | "compatibility-list";
    requiresReplacement?: boolean;
    requestPoolUsage?: RequestPoolUsage;
}

export interface CreateUploadPayload {
    tree: UploadTreeFile[];
    options: UploadOptions;
    mode?: UploadMode;
    turnstileToken?: string;
}

export const DOWNLOAD_PREPARE_CONCURRENCY = 4;

export interface PrepareDownloadPayload {
    url: string;
    password?: string;
    asciiFilenames?: boolean;
    correlationId?: string;
    /** Only used by direct URLs. */
    headers?: DirectRequestHeaders;
}

export type LoadCollectionPayload = Omit<PrepareDownloadPayload, "correlationId">;

export type PrepareDownloadResult =
    | { status: "ready"; draftId: string; collection: Collection }
    | { status: "passwordRequired"; invalid: boolean }
    | {
          status: "failed";
          code: "invalidUrl" | "unsupportedShare" | "remoteFailure";
          message: string;
      };

export interface CreateDownloadPayload {
    draftId: string;
    savePath: string;
    selectedPaths: string[];
    zipPasswords?: Record<string, string>;
    /** original relative node path → new basename (applied after collection load) */
    renames?: Record<string, string>;
    /** Direct URLs only: headers edited after preparation replace the prepared ones. */
    headers?: DirectRequestHeaders;
}

export interface ListZipEntriesPayload {
    draftId: string;
    fileId: string;
    zipPassword?: string;
}

export interface ChangeSavePathOptions {
    allowResetNonResumable?: boolean;
}

export type ListZipEntriesResult =
    | { status: "ready"; entries: TreeEntry[] }
    | { status: "passwordRequired"; invalid: boolean }
    | {
          status: "failed";
          code: "staleDraft" | "unsupportedProvider" | "zipNotFound";
          message: string;
      };

export interface ResumePayload {
    force?: boolean;
}

export const DOWNLOAD_TRANSFER_KIND = "kiosk-download-collection" as const;
export const DOWNLOAD_TRANSFER_VERSION = 1;

export type DownloadTransferFileStatus = "completed" | "pending";

export interface DownloadTransferFile {
    remoteId: string;
    path: string;
    name: string;
    size: number;
    selected: boolean;
    status: DownloadTransferFileStatus;
    completedElsewhere: boolean;
    sourceKind: "file" | "zip_entry";
    zipEntryJson?: string | null;
    sourceMetaJson?: string | null;
}

export interface DownloadTransferCollection {
    shareId: string;
    sourceUrl: string;
    passwordPlain?: string | null;
    name: string;
    rootId: string;
    segmentSize: number;
    expires: number;
    tree: CollectionTree;
    asciiFilenames: boolean;
    provider: DownloadProvider;
}

export interface DownloadTransferPayload {
    version: typeof DOWNLOAD_TRANSFER_VERSION;
    kind: typeof DOWNLOAD_TRANSFER_KIND;
    exportedAt: number;
    collection: DownloadTransferCollection;
    files: DownloadTransferFile[];
}

export interface SettingUpdatePayload<K extends SettingKey = SettingKey> {
    key: K;
    value: AppSettings[K];
}

export type UploadPlanProgress = {
    stage: "hashing" | "packing";
    current: number;
    total: number;
    /** Bytes processed so far during hashing. Only present on the hashing stage. */
    processedBytes?: number;
    /** Total bytes to hash across all hashing candidates. Only present on the hashing stage. */
    totalBytes?: number;
};

export type UploadSegmentDedupSnapshot = {
    existsCount: number;
    existsBytes: number;
    conflictCount: number;
    conflictBytes: number;
    uploadedCount: number;
    uploadedBytes: number;
};

export type MegaAccountState =
    | { loggedIn: false; persistent: boolean }
    | {
          loggedIn: true;
          persistent: boolean;
          email: string;
          name?: string;
          /** MEGA `utype`: 0 free, 1-4 Pro tiers, 100 business, 101 Pro Flexi. */
          proLevel: number;
          transferUsedBytes?: number;
          transferMaxBytes?: number;
      };

export type MegaLoginPayload = {
    email: string;
    password: string;
    mfaCode?: string;
};

export type MegaLoginResult =
    | { status: "ok"; account: MegaAccountState }
    | { status: "mfaRequired" };

export type IpcEvents = {
    "window:blur": () => void;
    "window:focus": () => void;
    "fn:toast": (message: string, data?: ToastData) => void;
    "renderer:reload": () => void;
    "download:changed": (change: TransferItemChange<DownloadItem>) => void;
    "download:extended-load-progress": (progress: {
        current: number;
        total: number;
        url: string;
    }) => void;
    "upload:changed": (change: TransferItemChange<UploadItem>) => void;
    "upload:plan-progress": (progress: UploadPlanProgress) => void;
    "setting:update": (payload: SettingUpdatePayload) => void;
    "updater:status-changed": (status: UpdaterStatus) => void;
    "updater:update-available": () => void;
    "updater:update-downloaded": () => void;
    "mega:accountChanged": (account: MegaAccountState) => void;
    "browserExtension:requestsAvailable": () => void;
};
