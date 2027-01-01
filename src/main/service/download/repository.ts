import { randomUUID } from "node:crypto";

import type { StartupResumeMode } from "@shared/settings";
import { usesRangeDependentControl } from "@shared/share-url";
import type {
    Collection,
    DirNode,
    DownloadItem,
    DownloadPauseReason,
    DownloadProvider,
    DownloadStatus,
    DownloadTransferPayload,
    FileDownloadStatus,
    FileNode,
    FileProgress,
    ZipNode,
} from "@shared/types";
import { DOWNLOAD_TRANSFER_KIND, DOWNLOAD_TRANSFER_VERSION } from "@shared/types";
import { normalizePath } from "@shared/utils";
import { isZipExtractMode, listZipNodes } from "@shared/zip-tree";

import type { KioskDownloader } from "../..";
import type { RelocationPlan } from "./relocate";
import type {
    CreateDownloadRecord,
    DownloadBundleRow,
    DownloadChunkRow,
    DownloadCollectionRow,
    DownloadFileRow,
    FlatTreeFile,
    MegaFileSourceMeta,
    TransferFileSourceMeta,
    WorkuploadFileSourceMeta,
    ZipEntryStoredMeta,
} from "./types";

import { ParsedTreeCache } from "../parsed-tree-cache";
import { transferChunkLayoutMatches, transferChunkSizes } from "./transfer-it-crypto";
import { parseWorkuploadFileSourceMeta, readRangeSupported } from "./types";
import { buildZipEntrySegmentChunks, supportsZipEntryPoolDownload } from "./zip-segment-map";

const COLLECTION_EXPIRED_ERROR = "Collection has expired.";
const RELOCATION_PLAN_PREFIX = "download-relocation:";
export const RELOCATION_RECOVERY_REQUIRED = "저장 경로 변경을 완전히 되돌리지 못했습니다.";

const COLLECTION_SELECT = `"id",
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
                    "ascii_filenames" AS "asciiFilenames",
                    COALESCE("provider", 'kiosk') AS "provider",
                    "bundle_id" AS "bundleId",
                    "ordinal",
                    "request_headers_json" AS "requestHeadersJson",
                    "pause_reason_json" AS "pauseReasonJson"`;

const FILE_SELECT = `"id",
                    "collection_id" AS "collectionId",
                    "remote_id" AS "remoteId",
                    "path",
                    "name",
                    "size",
                    "selected",
                    "status",
                    "downloaded_bytes" AS "downloadedBytes",
                    "paused_by_user" AS "pausedByUser",
                    "created_at" AS "createdAt",
                    "updated_at" AS "updatedAt",
                    "error",
                    COALESCE("source_kind", 'file') AS "sourceKind",
                    "zip_entry_json" AS "zipEntryJson",
                    "source_meta_json" AS "sourceMetaJson",
                    COALESCE("completed_elsewhere", 0) AS "completedElsewhere"`;

function tryParseZipEntryMeta(raw: string | null): ZipEntryStoredMeta | null {
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw) as ZipEntryStoredMeta;
    } catch {
        return null;
    }
}

function isCollectionExpired(expires: number) {
    return expires * 1000 <= Date.now();
}

function requireSegmentSize(value: number) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`Invalid collection segment size: ${value}.`);
    }

    return value;
}

function getChunkCount(fileSize: number, segmentSize: number) {
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
        return 0;
    }

    return Math.ceil(fileSize / requireSegmentSize(segmentSize));
}

function nowIso() {
    return new Date().toISOString();
}

function parseTree(value: string): DirNode {
    return JSON.parse(value) as DirNode;
}

function rowToCollection(row: DownloadCollectionRow, tree: DirNode): Collection {
    return {
        shareId: row.shareId,
        name: row.name,
        expires: row.expires,
        segmentSize: row.segmentSize,
        passwordProtected: row.passwordPlain != null,
        provider: row.provider ?? "kiosk",
        tree,
    };
}

function transferSourceMetaJson(
    loaded: CreateDownloadRecord["loaded"],
    remoteId: string,
): string | null {
    if (loaded.provider !== "transfer") {
        return null;
    }
    const nodeKey = loaded.nodeKeys.get(remoteId);
    if (!nodeKey) {
        return null;
    }
    const meta: TransferFileSourceMeta = { nodeKey };
    return JSON.stringify(meta);
}

function megaSourceMetaJson(
    loaded: CreateDownloadRecord["loaded"],
    remoteId: string,
): string | null {
    if (loaded.provider !== "mega") {
        return null;
    }
    const nodeKey = loaded.nodeKeys.get(remoteId);
    if (!nodeKey) {
        return null;
    }
    const meta: MegaFileSourceMeta = {
        nodeKey,
        ...(loaded.folderHandle ? { folderHandle: loaded.folderHandle } : {}),
    };
    return JSON.stringify(meta);
}

function workuploadSourceMetaJson(
    loaded: CreateDownloadRecord["loaded"],
    remoteId: string,
): string | null {
    if (loaded.provider !== "workupload") {
        return null;
    }
    const meta = loaded.fileMetaByRemoteId.get(remoteId);
    if (!meta) {
        throw new Error(`Missing Workupload source metadata for file: ${remoteId}.`);
    }
    return JSON.stringify(parseWorkuploadFileSourceMeta(JSON.stringify(meta)));
}

function directSourceMetaJson(loaded: CreateDownloadRecord["loaded"]): string | null {
    return loaded.provider === "direct" ? JSON.stringify(loaded.fileMeta) : null;
}

function normalizeTransferFile(file: DownloadFileRow) {
    const selected = file.selected === 1;
    const completedElsewhere = selected && file.status === "completed";
    return {
        remoteId: file.remoteId,
        path: file.path,
        name: file.name,
        size: file.size,
        selected,
        status: completedElsewhere ? ("completed" as const) : ("pending" as const),
        completedElsewhere,
        sourceKind: file.sourceKind,
        zipEntryJson: file.zipEntryJson,
        sourceMetaJson: file.sourceMetaJson,
    };
}

export function flattenDownloadTree(
    dir: DirNode,
    selectedPaths: Set<string>,
    zipPasswords: Record<string, string> | undefined,
    prefix: string[] = [],
    out: FlatTreeFile[] = [],
    zipContext: { remoteId: string; zipPath: string; archiveSize: number } | null = null,
) {
    for (const entry of dir.entries) {
        if (entry.kind === "file") {
            const node = entry.node as FileNode;
            const filePath = [...prefix, node.name].join("/");
            if (node.zipEntry && zipContext) {
                const meta: ZipEntryStoredMeta = {
                    ...node.zipEntry,
                    archiveSize: zipContext.archiveSize,
                    password: zipPasswords?.[zipContext.remoteId],
                };
                out.push({
                    remoteId: zipContext.remoteId,
                    path: filePath,
                    name: node.name,
                    size: node.zipEntry.uncompressedSize,
                    sourceKind: "zip_entry",
                    zipEntryJson: JSON.stringify(meta),
                    selected: isPathSelectedForExtract(filePath, selectedPaths, zipContext.zipPath),
                });
                continue;
            }
            out.push({
                remoteId: node.id,
                path: filePath,
                name: node.name,
                size: node.size,
                sourceKind: "file",
                zipEntryJson: null,
            });
            continue;
        }

        if (entry.kind === "zip") {
            const zip = entry.node as ZipNode;
            const zipPath = [...prefix, zip.name].join("/");
            if (isZipExtractMode(zipPath, selectedPaths)) {
                if (zip.entries) {
                    flattenDownloadTree(
                        { type: "dir", id: zip.id, name: zip.name, entries: zip.entries },
                        selectedPaths,
                        zipPasswords,
                        [...prefix, zip.name],
                        out,
                        { remoteId: zip.id, zipPath, archiveSize: zip.size },
                    );
                }
                continue;
            }
            out.push({
                remoteId: zip.id,
                path: zipPath,
                name: zip.name,
                size: zip.size,
                sourceKind: "file",
                zipEntryJson: null,
            });
            continue;
        }

        const child = entry.node as DirNode;
        flattenDownloadTree(
            child,
            selectedPaths,
            zipPasswords,
            [...prefix, child.name],
            out,
            zipContext,
        );
    }
    return out;
}

function isPathSelectedForExtract(filePath: string, selectedPaths: Set<string>, zipPath: string) {
    if (selectedPaths.size === 0) {
        return true;
    }
    const normalized = normalizePath(filePath);
    if (!normalized.startsWith(`${zipPath}/`)) {
        return false;
    }
    // Parent paths are ancestry markers only; full folder select stores every descendant path.
    return selectedPaths.has(normalized);
}

function isSelectedArchiveOrFile(filePath: string, selectedPaths: Set<string>, tree: DirNode) {
    if (selectedPaths.size === 0) {
        return true;
    }
    const normalized = normalizePath(filePath);
    for (const { path: zipPath } of listZipNodes(tree)) {
        if (normalized === zipPath && isZipExtractMode(zipPath, selectedPaths)) {
            return false;
        }
    }
    return selectedPaths.has(normalized);
}

export function listSelectedDownloadPaths(
    tree: DirNode,
    rawSelectedPaths: readonly string[],
    zipPasswords?: Record<string, string>,
) {
    const selectedPaths = new Set(rawSelectedPaths.map((entry) => normalizePath(entry)));
    return flattenDownloadTree(tree, selectedPaths, zipPasswords)
        .filter((file) => file.selected ?? isSelectedArchiveOrFile(file.path, selectedPaths, tree))
        .map((file) => file.path);
}

export function isUnderFolderPath(filePath: string, folderPath: string) {
    const file = normalizePath(filePath);
    const folder = normalizePath(folderPath);
    if (!folder) {
        return true;
    }
    return file === folder || file.startsWith(`${folder}/`);
}

export class DownloadRepository {
    private readonly treeCache = new ParsedTreeCache();
    private pathOwnershipVersion = 0;

    public constructor(private readonly kd: KioskDownloader) {}

    public getPathOwnershipVersion() {
        return this.pathOwnershipVersion;
    }

    private bumpPathOwnershipVersion() {
        this.pathOwnershipVersion += 1;
    }

    public syncExpiredCollections() {
        const collections = this.kd.lib.db.all<
            Pick<DownloadCollectionRow, "id" | "expires" | "error">
        >(
            `SELECT "id", "expires", "error"
             FROM "download_collection"
             WHERE "status" NOT IN ('completed', 'expired')`,
        );
        const timestamp = nowIso();
        for (const collection of collections) {
            if (
                !isCollectionExpired(collection.expires) ||
                collection.error?.startsWith(RELOCATION_RECOVERY_REQUIRED)
            ) {
                continue;
            }
            this.kd.lib.db.run(
                `UPDATE "download_collection"
                 SET "status" = 'expired', "updated_at" = ?, "error" = ?
                 WHERE "id" = ?`,
                [timestamp, COLLECTION_EXPIRED_ERROR, collection.id],
            );
        }
    }

    public ensureCollectionNotExpired(collectionId: string) {
        const collection = this.getCollection(collectionId);
        if (!collection) {
            return true;
        }
        if (collection.status === "expired") {
            return true;
        }
        if (!isCollectionExpired(collection.expires)) {
            return false;
        }
        this.markCollectionStatus(collectionId, "expired", COLLECTION_EXPIRED_ERROR);
        return true;
    }

    public restoreStartupState(mode: StartupResumeMode = "auto") {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_chunk"
                 SET "status" = 'pending', "updated_at" = ?, "error" = NULL
                 WHERE "status" = 'downloading'`,
                [timestamp],
            );
            if (mode === "manual") {
                // Leaving runnable work 'queued' would let the next schedule() (e.g. adding an
                // unrelated download) start it, so pause everything the way pauseCollection does.
                tx.run(
                    `UPDATE "download_file"
                     SET "status" = 'paused', "updated_at" = ?, "error" = NULL
                     WHERE "selected" = 1
                       AND "status" IN ('pending', 'downloading', 'inflating')
                       AND "paused_by_user" = 0
                       AND "collection_id" IN (
                           SELECT "id" FROM "download_collection"
                           WHERE "status" IN ('queued', 'downloading', 'inflating')
                       )`,
                    [timestamp],
                );
                tx.run(
                    `UPDATE "download_collection"
                     SET "status" = 'paused', "updated_at" = ?, "error" = NULL
                     WHERE "status" IN ('queued', 'downloading', 'inflating')`,
                    [timestamp],
                );
                tx.run(
                    `UPDATE "download_bundle"
                     SET "status" = 'paused', "updated_at" = ?, "error" = NULL
                     WHERE "status" IN ('queued', 'downloading', 'inflating')`,
                    [timestamp],
                );
            } else {
                tx.run(
                    `UPDATE "download_file"
                     SET "status" = 'pending', "updated_at" = ?, "error" = NULL
                     WHERE "status" IN ('downloading', 'inflating') AND "paused_by_user" = 0`,
                    [timestamp],
                );
                tx.run(
                    `UPDATE "download_collection"
                     SET "status" = 'queued', "updated_at" = ?, "error" = NULL
                     WHERE "status" IN ('downloading', 'inflating')`,
                    [timestamp],
                );
            }
            tx.run(
                `UPDATE "download_file"
                 SET "downloaded_bytes" = COALESCE((
                     SELECT MAX("downloaded_bytes")
                     FROM "download_chunk"
                     WHERE "file_id" = "download_file"."id"
                 ), 0)
                 WHERE "collection_id" IN (
                     SELECT "id" FROM "download_collection" WHERE "provider" = 'workupload'
                 )
                   AND "status" != 'completed'`,
            );
        });
        this.bumpPathOwnershipVersion();
    }

    public insertDownload(record: CreateDownloadRecord) {
        const collectionId = randomUUID();
        const timestamp = nowIso();
        const selectedPaths = new Set(record.selectedPaths.map((entry) => normalizePath(entry)));
        const tree = record.loaded.collection.tree;
        const treeFiles = flattenDownloadTree(tree, selectedPaths, record.zipPasswords);
        const segmentSize = requireSegmentSize(record.loaded.collection.segmentSize);
        const fileRows = treeFiles.map((file) => ({
            ...file,
            id: randomUUID(),
            selected: file.selected ?? isSelectedArchiveOrFile(file.path, selectedPaths, tree),
        }));
        if (usesMegaNodeTree(record.loaded.provider)) {
            this.assertUniqueDownloadPaths(
                fileRows.filter((file) => file.selected).map((file) => file.path),
                record.asciiFilenames,
            );
        }
        const selectedCount = fileRows.filter((file) => file.selected).length;
        if (selectedCount === 0) {
            throw new Error("No files selected.");
        }
        const collectionStatus = record.startPaused ? "paused" : "queued";

        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `INSERT INTO "download_collection"
                 ("id", "share_id", "source_url", "password_plain", "name", "root_id",
                  "segment_size", "expires", "tree_json", "save_path", "status",
                  "created_at", "updated_at", "elapsed_ms", "error", "ascii_filenames",
                  "provider", "bundle_id", "ordinal", "request_headers_json")
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`,
                [
                    collectionId,
                    record.loaded.collection.shareId,
                    record.url,
                    record.password || null,
                    record.loaded.collection.name,
                    record.loaded.rootId,
                    segmentSize,
                    record.loaded.collection.expires,
                    JSON.stringify(record.loaded.collection.tree),
                    record.savePath,
                    collectionStatus,
                    timestamp,
                    timestamp,
                    record.asciiFilenames ? 1 : 0,
                    record.loaded.provider,
                    record.bundleId ?? null,
                    record.ordinal ?? 0,
                    record.requestHeaders ? JSON.stringify(record.requestHeaders) : null,
                ],
            );

            for (const file of fileRows) {
                const fileStatus = record.startPaused && file.selected ? "paused" : "pending";
                tx.run(
                    `INSERT INTO "download_file"
                     ("id", "collection_id", "remote_id", "path", "name", "size", "selected",
                      "status", "downloaded_bytes", "paused_by_user", "created_at", "updated_at",
                      "error", "source_kind", "zip_entry_json", "source_meta_json")
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?, ?, ?)`,
                    [
                        file.id,
                        collectionId,
                        file.remoteId,
                        file.path,
                        file.name,
                        file.size,
                        file.selected ? 1 : 0,
                        fileStatus,
                        timestamp,
                        timestamp,
                        file.sourceKind,
                        file.zipEntryJson,
                        file.sourceMetaJson ??
                            transferSourceMetaJson(record.loaded, file.remoteId) ??
                            megaSourceMetaJson(record.loaded, file.remoteId) ??
                            workuploadSourceMetaJson(record.loaded, file.remoteId) ??
                            directSourceMetaJson(record.loaded),
                    ],
                );
            }
        });
        this.bumpPathOwnershipVersion();

        return collectionId;
    }

    public buildTransferPayload(collectionId: string): DownloadTransferPayload {
        const collection = this.getCollection(collectionId);
        if (!collection) {
            throw new Error("Collection not found.");
        }
        const files = this.listFiles(collectionId).map((file) => normalizeTransferFile(file));
        return {
            version: DOWNLOAD_TRANSFER_VERSION,
            kind: DOWNLOAD_TRANSFER_KIND,
            exportedAt: Date.now(),
            collection: {
                shareId: collection.shareId,
                sourceUrl: collection.sourceUrl,
                passwordPlain: collection.passwordPlain,
                name: collection.name,
                rootId: collection.rootId,
                segmentSize: collection.segmentSize,
                expires: collection.expires,
                tree: parseTree(collection.treeJson),
                asciiFilenames: collection.asciiFilenames === 1,
                provider: collection.provider ?? "kiosk",
            },
            files,
        };
    }

    public insertImportedDownload(
        payload: DownloadTransferPayload,
        savePath: string,
        startPaused = false,
    ) {
        if (!payload.files.some((file) => file.selected)) {
            throw new Error("No files selected.");
        }
        if (usesMegaNodeTree(payload.collection.provider)) {
            this.assertUniqueDownloadPaths(
                payload.files.filter((file) => file.selected).map((file) => file.path),
                payload.collection.asciiFilenames,
            );
        }

        const collectionId = randomUUID();
        const timestamp = nowIso();
        const segmentSize = requireSegmentSize(payload.collection.segmentSize);
        const hasPending = payload.files.some((file) => file.selected && file.status === "pending");
        const expired = hasPending && isCollectionExpired(payload.collection.expires);
        const status: DownloadStatus = !hasPending
            ? "completed"
            : expired
              ? "expired"
              : startPaused
                ? "paused"
                : "queued";

        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `INSERT INTO "download_collection"
                 ("id", "share_id", "source_url", "password_plain", "name", "root_id",
                  "segment_size", "expires", "tree_json", "save_path", "status",
                  "created_at", "updated_at", "elapsed_ms", "error", "ascii_filenames",
                  "provider", "bundle_id", "ordinal")
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, 0)`,
                [
                    collectionId,
                    payload.collection.shareId,
                    payload.collection.sourceUrl,
                    payload.collection.passwordPlain || null,
                    payload.collection.name,
                    payload.collection.rootId,
                    segmentSize,
                    payload.collection.expires,
                    JSON.stringify(payload.collection.tree),
                    savePath,
                    status,
                    timestamp,
                    timestamp,
                    expired ? COLLECTION_EXPIRED_ERROR : null,
                    payload.collection.asciiFilenames ? 1 : 0,
                    payload.collection.provider,
                ],
            );

            for (const file of payload.files) {
                const completedElsewhere =
                    file.selected && file.status === "completed" && file.completedElsewhere;
                const fileStatus: FileDownloadStatus =
                    file.selected && file.status === "completed"
                        ? "completed"
                        : startPaused && file.selected
                          ? "paused"
                          : "pending";
                tx.run(
                    `INSERT INTO "download_file"
                     ("id", "collection_id", "remote_id", "path", "name", "size", "selected",
                      "status", "downloaded_bytes", "paused_by_user", "created_at", "updated_at",
                      "error", "source_kind", "zip_entry_json", "source_meta_json",
                      "completed_elsewhere")
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?)`,
                    [
                        randomUUID(),
                        collectionId,
                        file.remoteId,
                        normalizePath(file.path),
                        file.name,
                        file.size,
                        file.selected ? 1 : 0,
                        fileStatus,
                        fileStatus === "completed" ? file.size : 0,
                        timestamp,
                        timestamp,
                        file.sourceKind,
                        file.zipEntryJson ?? null,
                        file.sourceMetaJson ?? null,
                        completedElsewhere ? 1 : 0,
                    ],
                );
            }
        });
        this.bumpPathOwnershipVersion();

        return collectionId;
    }

    public listItems() {
        const collections = this.kd.lib.db.all<DownloadCollectionRow>(
            `SELECT ${COLLECTION_SELECT}
             FROM "download_collection"
             ORDER BY "created_at" DESC`,
        );
        return [
            ...this.listBundles().map((bundle) => this.buildBundleItem(bundle)),
            ...collections
                .filter((collection) => !collection.bundleId)
                .map((collection) => this.buildItem(collection)),
        ].sort((left, right) => right.createdAt - left.createdAt);
    }

    public getItem(collectionId: string) {
        const bundle = this.getBundle(collectionId);
        if (bundle) return this.buildBundleItem(bundle);
        const collection = this.getCollection(collectionId);
        return collection ? this.buildItem(collection) : null;
    }

    public insertBundle(record: {
        id: string;
        sourceInput: string;
        password?: string;
        name: string;
        treeJson: string;
        manifestJson: string;
        savePath: string;
        expires: number;
        startPaused?: boolean;
    }) {
        const timestamp = nowIso();
        this.kd.lib.db.run(
            `INSERT INTO "download_bundle"
             ("id", "source_input", "password_plain", "name", "tree_json", "manifest_json",
              "save_path", "status", "expires", "created_at", "updated_at", "error")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
            [
                record.id,
                record.sourceInput,
                record.password || null,
                record.name,
                record.treeJson,
                record.manifestJson,
                record.savePath,
                record.startPaused ? "paused" : "queued",
                record.expires,
                timestamp,
                timestamp,
            ],
        );
        this.bumpPathOwnershipVersion();
    }

    public listBundles() {
        return this.kd.lib.db.all<DownloadBundleRow>(bundleSelectSql());
    }

    public getBundle(bundleId: string) {
        return this.kd.lib.db.get<DownloadBundleRow>(
            bundleSelectSql() + ` WHERE "id" = ? LIMIT 1`,
            [bundleId],
        );
    }

    public getBundleByCollection(collectionId: string) {
        return this.kd.lib.db.get<DownloadBundleRow>(
            bundleSelectSql() +
                ` WHERE "id" = (SELECT "bundle_id" FROM "download_collection" WHERE "id" = ?) LIMIT 1`,
            [collectionId],
        );
    }

    public listBundleCollections(bundleId: string) {
        return this.kd.lib.db.all<DownloadCollectionRow>(
            `SELECT ${COLLECTION_SELECT}
             FROM "download_collection" WHERE "bundle_id" = ? ORDER BY "ordinal" ASC`,
            [bundleId],
        );
    }

    public listBundleFiles(bundleId: string) {
        return this.kd.lib.db.all<DownloadFileRow>(
            `SELECT ${FILE_SELECT}
             FROM "download_file"
             WHERE "collection_id" IN (
                SELECT "id" FROM "download_collection" WHERE "bundle_id" = ?
             )
             ORDER BY "path" ASC, "id" ASC`,
            [bundleId],
        );
    }

    /**
     * Progress-path snapshot without parsing treeJson.
     * `progress` contains only logical keys affected by `dirtyFileIds`.
     */
    public getBundleProgressSnapshot(bundleId: string, dirtyFileIds: ReadonlySet<string>) {
        const bundle = this.getBundle(bundleId);
        if (!bundle) {
            return null;
        }
        const collections = this.listBundleCollections(bundleId);
        const manifest = JSON.parse(bundle.manifestJson) as {
            selectedPaths?: string[];
            splitFiles: Array<{
                path: string;
                size: number;
                pieces: Array<{ remoteFileId: string; length: number }>;
            }>;
        };
        const physicalByRemoteId = new Map<string, DownloadFileRow>();
        const filesById = new Map<string, DownloadFileRow>();
        for (const file of this.listBundleFiles(bundleId)) {
            filesById.set(file.id, file);
            if (file.selected !== 1) continue;
            physicalByRemoteId.set(file.remoteId, file);
        }

        const mappedRemoteIds = new Set<string>();
        const splitByLogicalPath = new Map<
            string,
            {
                path: string;
                size: number;
                pieces: Array<{ remoteFileId: string; length: number }>;
                files: DownloadFileRow[];
            }
        >();
        const remoteIdToLogicalPaths = new Map<string, string[]>();

        for (const logical of manifest.splitFiles) {
            logical.pieces.forEach((piece) => mappedRemoteIds.add(piece.remoteFileId));
            if (manifest.selectedPaths && !manifest.selectedPaths.includes(logical.path)) continue;
            const files = logical.pieces
                .map((piece) => physicalByRemoteId.get(piece.remoteFileId))
                .filter((file): file is DownloadFileRow => file != null);
            if (files.length === 0) continue;
            splitByLogicalPath.set(logical.path, {
                path: logical.path,
                size: logical.size,
                pieces: logical.pieces,
                files,
            });
            for (const piece of logical.pieces) {
                const paths = remoteIdToLogicalPaths.get(piece.remoteFileId) ?? [];
                paths.push(logical.path);
                remoteIdToLogicalPaths.set(piece.remoteFileId, paths);
            }
        }

        const summary = { transferredBytes: 0, totalBytes: 0, completedFiles: 0, totalFiles: 0 };
        for (const logical of splitByLogicalPath.values()) {
            const downloaded = downloadedForSplit(logical, physicalByRemoteId);
            const status = aggregateDownloadPieceStatus(logical.files);
            summary.transferredBytes += downloaded;
            summary.totalBytes += logical.size;
            summary.totalFiles += 1;
            if (status === "completed") summary.completedFiles += 1;
        }
        for (const file of physicalByRemoteId.values()) {
            if (mappedRemoteIds.has(file.remoteId)) continue;
            summary.transferredBytes += file.downloadedBytes;
            summary.totalBytes += file.size;
            summary.totalFiles += 1;
            if (file.status === "completed") summary.completedFiles += 1;
        }

        const dirtyLogicalPaths = new Set<string>();
        const dirtyPlainFileIds = new Set<string>();
        for (const fileId of dirtyFileIds) {
            const file = filesById.get(fileId);
            if (!file || file.selected !== 1) continue;
            const logicalPaths = remoteIdToLogicalPaths.get(file.remoteId);
            if (logicalPaths) {
                for (const logicalPath of logicalPaths) {
                    dirtyLogicalPaths.add(logicalPath);
                }
                continue;
            }
            dirtyPlainFileIds.add(fileId);
        }

        const progress: Record<string, FileProgress> = {};
        for (const logicalPath of dirtyLogicalPaths) {
            const logical = splitByLogicalPath.get(logicalPath);
            if (!logical) continue;
            const downloaded = downloadedForSplit(logical, physicalByRemoteId);
            progress[logical.path] = {
                fileId: `${logical.files[0].id}::extended::${encodeURIComponent(logical.path)}`,
                path: logical.path,
                status: aggregateDownloadPieceStatus(logical.files),
                downloaded,
                size: logical.size,
                selected: true,
                error: logical.files.find((file) => file.error)?.error ?? undefined,
            };
        }
        for (const fileId of dirtyPlainFileIds) {
            const file = filesById.get(fileId);
            if (!file) continue;
            progress[file.path] = {
                fileId: file.id,
                path: file.path,
                status: file.status,
                downloaded: file.downloadedBytes,
                size: file.size,
                selected: true,
                error: file.error ?? undefined,
            };
        }

        return {
            progress,
            summary,
            status: computeBundleStatus(collections, bundle.status),
            subCollectionIds: collections.map((collection) => collection.id),
            elapsedMs: collections.reduce((sum, collection) => sum + collection.elapsedMs, 0),
            updatedAt: Math.max(
                Date.parse(bundle.updatedAt),
                ...collections.map((collection) => Date.parse(collection.updatedAt)),
            ),
        };
    }

    public markBundleStatus(bundleId: string, status: DownloadStatus, error?: string | null) {
        this.kd.lib.db.run(
            `UPDATE "download_bundle" SET "status" = ?, "updated_at" = ?, "error" = ? WHERE "id" = ?`,
            [status, nowIso(), error ?? null, bundleId],
        );
        this.bumpPathOwnershipVersion();
    }

    public saveRelocationPlan(id: string, plan: RelocationPlan) {
        return this.kd.lib.db.appState.upsert(
            RELOCATION_PLAN_PREFIX + id,
            JSON.stringify(plan),
            nowIso(),
        );
    }

    public async listRelocationPlans() {
        const rows = await this.kd.lib.db.appState.listByPrefix(RELOCATION_PLAN_PREFIX);
        return rows.map((row) => ({
            id: row.key.slice(RELOCATION_PLAN_PREFIX.length),
            plan: JSON.parse(row.value) as RelocationPlan,
        }));
    }

    public clearRelocationPlan(id: string) {
        this.kd.lib.db.run(`DELETE FROM "app_state" WHERE "key" = ?`, [
            RELOCATION_PLAN_PREFIX + id,
        ]);
    }

    public finishRelocationRecovery(id: string) {
        return this.kd.lib.db.transaction(() => {
            this.recomputeCollectionStatus(id);
            this.clearRelocationPlan(id);
            return this.getCollection(id)?.status;
        });
    }

    public markRelocationRecoveryRequired(id: string, message: string) {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_collection"
                 SET "status" = 'error', "error" = ?, "updated_at" = ?, "pause_reason_json" = NULL
                 WHERE "id" = ? OR ("bundle_id" = ? AND "status" != 'completed')`,
                [message, timestamp, id, id],
            );
            tx.run(
                `UPDATE "download_bundle"
                 SET "status" = 'error', "error" = ?, "updated_at" = ? WHERE "id" = ?`,
                [message, timestamp, id],
            );
        });
        this.bumpPathOwnershipVersion();
    }

    public deleteBundle(bundleId: string) {
        this.kd.lib.db.run(`DELETE FROM "download_bundle" WHERE "id" = ?`, [bundleId]);
        this.treeCache.delete(bundleId);
        this.bumpPathOwnershipVersion();
    }

    public getCollection(collectionId: string) {
        return this.kd.lib.db.get<DownloadCollectionRow>(
            `SELECT ${COLLECTION_SELECT}
             FROM "download_collection"
             WHERE "id" = ?
             LIMIT 1`,
            [collectionId],
        );
    }

    public listMegaQuotaPausedCollections() {
        return this.kd.lib.db.all<DownloadCollectionRow>(
            `SELECT ${COLLECTION_SELECT}
             FROM "download_collection"
             WHERE "status" = 'paused' AND "provider" = 'mega' AND "pause_reason_json" IS NOT NULL
             ORDER BY "created_at" ASC`,
        );
    }

    public listRunnableCollections() {
        return this.kd.lib.db.all<DownloadCollectionRow>(
            `SELECT ${COLLECTION_SELECT}
             FROM "download_collection"
             WHERE "status" IN ('queued', 'downloading', 'inflating')
             ORDER BY "created_at" ASC`,
        );
    }

    public listOsProgressRows() {
        return this.kd.lib.db.all<{
            id: string;
            bundleId: string | null;
            status: DownloadStatus;
            transferredBytes: number;
            totalBytes: number;
        }>(
            `SELECT c."id" AS "id",
                    c."bundle_id" AS "bundleId",
                    c."status" AS "status",
                    COALESCE(SUM(CASE WHEN f."selected" = 1 THEN f."downloaded_bytes" ELSE 0 END), 0)
                        AS "transferredBytes",
                    COALESCE(SUM(CASE WHEN f."selected" = 1 THEN f."size" ELSE 0 END), 0)
                        AS "totalBytes"
             FROM "download_collection" c
             LEFT JOIN "download_file" f ON f."collection_id" = c."id"
             LEFT JOIN "download_bundle" b ON b."id" = c."bundle_id"
             WHERE (c."bundle_id" IS NULL AND c."status" NOT IN ('completed', 'expired'))
                OR (c."bundle_id" IS NOT NULL AND b."status" NOT IN ('completed', 'expired'))
             GROUP BY c."id"
             ORDER BY c."created_at" ASC`,
        );
    }

    public listFiles(collectionId: string) {
        return this.kd.lib.db.all<DownloadFileRow>(
            `SELECT ${FILE_SELECT}
             FROM "download_file"
             WHERE "collection_id" = ?
             ORDER BY "path" ASC`,
            [collectionId],
        );
    }

    public listPendingFiles(collectionId: string) {
        return this.kd.lib.db.all<DownloadFileRow>(
            `SELECT ${FILE_SELECT}
             FROM "download_file"
             WHERE "collection_id" = ?
               AND "selected" = 1
               AND "status" = 'pending'
             ORDER BY "created_at" ASC, "path" ASC`,
            [collectionId],
        );
    }

    public hasPendingFile(collectionId: string, excludedFileIds: Iterable<string> = []) {
        const excluded = [...excludedFileIds];
        const row = this.kd.lib.db.get<{ found: number }>(
            `SELECT 1 AS "found"
             FROM "download_file"
             WHERE "collection_id" = ?
               AND "selected" = 1
               AND "status" = 'pending'
               ${excluded.length > 0 ? `AND "id" NOT IN (${excluded.map(() => "?").join(", ")})` : ""}
             LIMIT 1`,
            [collectionId, ...excluded],
        );
        return row?.found === 1;
    }

    public getNextPendingFile(
        collectionId: string,
        prioritizedFileIds: Iterable<string> = [],
        excludedFileIds: Iterable<string> = [],
    ) {
        const prioritized = [...prioritizedFileIds].slice(0, 400);
        const excluded = [...excludedFileIds];
        return this.kd.lib.db.get<DownloadFileRow>(
            `SELECT ${FILE_SELECT}
             FROM "download_file"
             WHERE "collection_id" = ?
               AND "selected" = 1
               AND "status" = 'pending'
               ${excluded.length > 0 ? `AND "id" NOT IN (${excluded.map(() => "?").join(", ")})` : ""}
             ORDER BY ${prioritized.length > 0 ? `CASE WHEN "id" IN (${prioritized.map(() => "?").join(", ")}) THEN 0 ELSE 1 END,` : ""}
                      "created_at" ASC, "path" ASC
             LIMIT 1`,
            [collectionId, ...excluded, ...prioritized],
        );
    }

    public getFilesByIds(collectionId: string, fileIds: Iterable<string>) {
        const ids = [...new Set(fileIds)];
        if (ids.length === 0) {
            return [];
        }

        return ids.flatMap((_, offset) => {
            if (offset % 400 !== 0) {
                return [];
            }
            const batch = ids.slice(offset, offset + 400);
            return this.kd.lib.db.all<DownloadFileRow>(
                `SELECT ${FILE_SELECT}
                 FROM "download_file"
                 WHERE "collection_id" = ?
                   AND "id" IN (${batch.map(() => "?").join(", ")})`,
                [collectionId, ...batch],
            );
        });
    }

    public getSummary(collectionId: string) {
        const row = this.kd.lib.db.get<{
            transferredBytes: number | null;
            totalBytes: number | null;
            completedFiles: number;
            totalFiles: number;
        }>(
            `SELECT COALESCE(SUM("downloaded_bytes"), 0) AS "transferredBytes",
                    COALESCE(SUM("size"), 0) AS "totalBytes",
                    SUM(CASE WHEN "status" = 'completed' THEN 1 ELSE 0 END) AS "completedFiles",
                    COUNT(*) AS "totalFiles"
             FROM "download_file"
             WHERE "collection_id" = ? AND "selected" = 1`,
            [collectionId],
        );
        return {
            transferredBytes: Number(row?.transferredBytes ?? 0),
            totalBytes: Number(row?.totalBytes ?? 0),
            completedFiles: Number(row?.completedFiles ?? 0),
            totalFiles: Number(row?.totalFiles ?? 0),
        };
    }

    public getFile(fileId: string) {
        return this.kd.lib.db.get<DownloadFileRow>(
            `SELECT ${FILE_SELECT}
             FROM "download_file"
             WHERE "id" = ?
             LIMIT 1`,
            [fileId],
        );
    }

    public listChunks(fileId: string) {
        const file = this.getFile(fileId);
        const collection = file ? this.getCollection(file.collectionId) : null;
        return file && collection ? this.buildChunks(collection, file) : [];
    }

    /**
     * Drop Transfer chunk rows whose stored offset/size no longer match the current schedule.
     * Returns true when rows were deleted so callers can clear the part file.
     */
    public reconcileTransferChunkLayout(fileId: string) {
        const file = this.getFile(fileId);
        const collection = file ? this.getCollection(file.collectionId) : null;
        if (!file || !collection || !usesMegaChunkLayout(collection.provider)) {
            return false;
        }

        const stored = this.kd.lib.db.all<Pick<DownloadChunkRow, "chunkIndex" | "offset" | "size">>(
            `SELECT "chunk_index" AS "chunkIndex", "offset", "size"
             FROM "download_chunk"
             WHERE "file_id" = ?
               AND "status" IN ('pending', 'downloading', 'completed', 'error')
             ORDER BY "chunk_index" ASC`,
            [fileId],
        );
        if (stored.length === 0) {
            return false;
        }

        if (transferChunkLayoutMatches(stored, transferChunkSizes(file.size))) {
            return false;
        }

        this.deleteAllChunksForFile(fileId);
        this.syncFileDownloadedBytes(fileId);
        return true;
    }

    public listPendingChunks(fileId: string) {
        return this.listChunks(fileId).filter(
            (chunk) => chunk.status === "pending" || chunk.status === "error",
        );
    }

    public markCollectionStatus(
        collectionId: string,
        status: DownloadStatus,
        error?: string | null,
    ) {
        this.kd.lib.db.run(
            `UPDATE "download_collection"
             SET "status" = ?, "updated_at" = ?, "error" = ?,
                 "pause_reason_json" = CASE WHEN ? = 'paused' THEN "pause_reason_json" END
             WHERE "id" = ?`,
            [status, nowIso(), error ?? null, status, collectionId],
        );
    }

    public addCollectionElapsedMs(collectionId: string, deltaMs: number) {
        // Monotonic timers should only produce positive deltas; ignore invalid values defensively.
        if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
            return;
        }

        this.kd.lib.db.run(
            `UPDATE "download_collection"
             SET "elapsed_ms" = "elapsed_ms" + ?, "updated_at" = ?
             WHERE "id" = ?`,
            [Math.round(deltaMs), nowIso(), collectionId],
        );
    }

    public getCollectionElapsedMs(collectionId: string) {
        const row = this.kd.lib.db.get<{ elapsedMs: number }>(
            `SELECT "elapsed_ms" AS "elapsedMs"
             FROM "download_collection"
             WHERE "id" = ?
             LIMIT 1`,
            [collectionId],
        );
        return row?.elapsedMs ?? 0;
    }

    public updateCollectionFreshMeta(collectionId: string, meta: { expires: number }) {
        this.kd.lib.db.run(
            `UPDATE "download_collection"
             SET "expires" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [meta.expires, nowIso(), collectionId],
        );
    }

    public markFileStatus(fileId: string, status: FileDownloadStatus, error?: string | null) {
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "status" = ?, "updated_at" = ?, "error" = ?
             WHERE "id" = ?`,
            [status, nowIso(), error ?? null, fileId],
        );
        this.bumpPathOwnershipVersion();
    }

    public setFilePausedByUser(fileId: string, paused: boolean) {
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "paused_by_user" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [paused ? 1 : 0, nowIso(), fileId],
        );
    }

    public markChunkDownloading(chunk: DownloadChunkRow) {
        this.kd.lib.db.run(
            `INSERT INTO "download_chunk"
             ("collection_id", "file_id", "chunk_index", "offset", "size", "status",
              "downloaded_bytes", "attempts", "updated_at", "error")
             VALUES (?, ?, ?, ?, ?, 'downloading', 0, 1, ?, NULL)
             ON CONFLICT("file_id", "chunk_index") DO UPDATE
             SET "collection_id" = excluded."collection_id",
                 "offset" = excluded."offset",
                 "size" = excluded."size",
                 "status" = 'downloading',
                 "attempts" = "download_chunk"."attempts" + 1,
                 "updated_at" = excluded."updated_at",
                 "error" = NULL`,
            [
                chunk.collectionId,
                chunk.fileId,
                chunk.chunkIndex,
                chunk.offset,
                chunk.size,
                nowIso(),
            ],
        );
    }

    public markChunkCompleted(chunk: DownloadChunkRow, bytes: number) {
        this.kd.lib.db.run(
            `INSERT INTO "download_chunk"
             ("collection_id", "file_id", "chunk_index", "offset", "size", "status",
              "downloaded_bytes", "attempts", "updated_at", "error")
             VALUES (?, ?, ?, ?, ?, 'completed', ?, 0, ?, NULL)
             ON CONFLICT("file_id", "chunk_index") DO UPDATE
             SET "collection_id" = excluded."collection_id",
                 "offset" = excluded."offset",
                 "size" = excluded."size",
                 "status" = 'completed',
                 "downloaded_bytes" = excluded."downloaded_bytes",
                 "updated_at" = excluded."updated_at",
                 "error" = NULL`,
            [
                chunk.collectionId,
                chunk.fileId,
                chunk.chunkIndex,
                chunk.offset,
                chunk.size,
                bytes,
                nowIso(),
            ],
        );
    }

    public markChunkPending(fileId: string, chunkIndex: number) {
        this.kd.lib.db.run(
            `UPDATE "download_chunk"
             SET "status" = 'pending', "updated_at" = ?, "error" = NULL
             WHERE "file_id" = ? AND "chunk_index" = ?`,
            [nowIso(), fileId, chunkIndex],
        );
    }

    public markChunkPartial(fileId: string, chunkIndex: number, downloadedBytes: number) {
        if (!Number.isFinite(downloadedBytes)) {
            return;
        }
        this.kd.lib.db.run(
            `UPDATE "download_chunk"
             SET "downloaded_bytes" = MIN("size", MAX("downloaded_bytes", ?)),
                 "updated_at" = ?
             WHERE "file_id" = ? AND "chunk_index" = ?`,
            [Math.max(0, Math.floor(downloadedBytes)), nowIso(), fileId, chunkIndex],
        );
    }

    public resetChunkPartial(fileId: string, chunkIndex: number) {
        this.kd.lib.db.run(
            `DELETE FROM "download_chunk"
             WHERE "file_id" = ? AND "chunk_index" = ?`,
            [fileId, chunkIndex],
        );
    }

    public markChunkError(chunk: DownloadChunkRow, error: string) {
        this.kd.lib.db.run(
            `INSERT INTO "download_chunk"
             ("collection_id", "file_id", "chunk_index", "offset", "size", "status",
              "downloaded_bytes", "attempts", "updated_at", "error")
             VALUES (?, ?, ?, ?, ?, 'error', 0, 0, ?, ?)
             ON CONFLICT("file_id", "chunk_index") DO UPDATE
             SET "collection_id" = excluded."collection_id",
                 "offset" = excluded."offset",
                 "size" = excluded."size",
                 "status" = 'error',
                 "downloaded_bytes" = 0,
                 "updated_at" = excluded."updated_at",
                 "error" = excluded."error"`,
            [
                chunk.collectionId,
                chunk.fileId,
                chunk.chunkIndex,
                chunk.offset,
                chunk.size,
                nowIso(),
                error,
            ],
        );
    }

    public resetRunningChunksForFile(fileId: string) {
        this.kd.lib.db.run(
            `UPDATE "download_chunk"
             SET "status" = 'pending', "updated_at" = ?, "error" = NULL
             WHERE "file_id" = ? AND "status" = 'downloading'`,
            [nowIso(), fileId],
        );
    }

    public resetErroredChunksForFile(fileId: string) {
        this.kd.lib.db.run(
            `DELETE FROM "download_chunk"
             WHERE "file_id" = ? AND "status" = 'error'`,
            [fileId],
        );
    }

    public hasErroredChunk(fileId: string) {
        const row = this.kd.lib.db.get<{ count: number }>(
            `SELECT COUNT(*) AS "count"
             FROM "download_chunk"
             WHERE "file_id" = ? AND "status" = 'error'`,
            [fileId],
        );
        return Number(row?.count ?? 0) > 0;
    }

    /** `pauseReason` is kept until the collection runs again; a user pause clears it. */
    public pauseCollection(collectionId: string, pauseReason?: DownloadPauseReason) {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_collection"
                 SET "status" = 'paused', "updated_at" = ?, "error" = NULL, "pause_reason_json" = ?
                 WHERE "id" = ?`,
                [timestamp, pauseReason ? JSON.stringify(pauseReason) : null, collectionId],
            );
            tx.run(
                `UPDATE "download_file"
                 SET "status" = 'paused', "updated_at" = ?, "error" = NULL
                 WHERE "collection_id" = ?
                   AND "selected" = 1
                   AND "status" IN ('pending', 'downloading', 'inflating')
                   AND "paused_by_user" = 0`,
                [timestamp, collectionId],
            );
            tx.run(
                `UPDATE "download_chunk"
                 SET "status" = 'pending', "updated_at" = ?, "error" = NULL
                 WHERE "collection_id" = ? AND "status" = 'downloading'`,
                [timestamp, collectionId],
            );
        });
    }

    public resumeCollection(
        collectionId: string,
        _force: boolean,
        options: { preserveUserPauses?: boolean } = {},
    ) {
        if (this.ensureCollectionNotExpired(collectionId)) {
            return;
        }
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_collection"
                 SET "status" = 'queued', "updated_at" = ?, "error" = NULL,
                     "pause_reason_json" = NULL
                 WHERE "id" = ? AND "status" != 'completed'`,
                [timestamp, collectionId],
            );
            tx.run(
                `DELETE FROM "download_chunk"
                 WHERE "status" = 'error' AND "file_id" IN (
                     SELECT "id" FROM "download_file"
                     WHERE "collection_id" = ?
                       AND "selected" = 1
                       AND "completed_elsewhere" = 0
                        AND (? = 0 OR "paused_by_user" = 0)
                       AND "status" IN ('paused', 'pending', 'error')
                 )`,
                [collectionId, options.preserveUserPauses ? 1 : 0],
            );
            tx.run(
                `UPDATE "download_file"
                 SET "status" = 'pending',
                     "paused_by_user" = 0,
                     "updated_at" = ?,
                     "error" = NULL
                 WHERE "collection_id" = ?
                   AND "selected" = 1
                   AND "completed_elsewhere" = 0
                    AND (? = 0 OR "paused_by_user" = 0)
                   AND "status" IN ('paused', 'error')`,
                [timestamp, collectionId, options.preserveUserPauses ? 1 : 0],
            );
        });
    }

    public pauseFile(fileId: string) {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_file"
                 SET "status" = 'paused', "paused_by_user" = 1, "updated_at" = ?, "error" = NULL
                 WHERE "id" = ? AND "status" != 'completed'`,
                [timestamp, fileId],
            );
            tx.run(
                `UPDATE "download_chunk"
                 SET "status" = 'pending', "updated_at" = ?, "error" = NULL
                 WHERE "file_id" = ? AND "status" = 'downloading'`,
                [timestamp, fileId],
            );
        });
    }

    public resumeFile(fileId: string, _force: boolean) {
        const file = this.getFile(fileId);
        if (
            !file ||
            file.selected !== 1 ||
            file.completedElsewhere === 1 ||
            !["paused", "pending", "error"].includes(file.status) ||
            this.ensureCollectionNotExpired(file.collectionId)
        ) {
            return;
        }
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_file"
                 SET "status" = 'pending',
                     "paused_by_user" = 0,
                     "updated_at" = ?,
                     "error" = NULL
                 WHERE "id" = ? AND "status" IN ('paused', 'pending', 'error')`,
                [timestamp, fileId],
            );
            tx.run(
                `DELETE FROM "download_chunk"
                 WHERE "file_id" = ? AND "status" = 'error'`,
                [fileId],
            );
        });
    }

    public includeFile(fileId: string) {
        const file = this.getFile(fileId);
        if (!file) {
            throw new Error("File not found.");
        }
        if (file.completedElsewhere === 1) {
            return;
        }
        if (file.selected === 1) {
            return;
        }
        this.assertIncludedPathsUnique(file.collectionId, [file.id]);

        const timestamp = nowIso();
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "selected" = 1,
                 "status" = 'pending',
                 "paused_by_user" = 0,
                 "updated_at" = ?,
                 "error" = NULL
             WHERE "id" = ?`,
            [timestamp, fileId],
        );
        this.bumpPathOwnershipVersion();
    }

    public includeFolder(collectionId: string, folderPath: string) {
        const files = this.listFiles(collectionId).filter(
            (file) => file.selected === 0 && isUnderFolderPath(file.path, folderPath),
        );
        if (files.length === 0) {
            return [];
        }
        this.assertIncludedPathsUnique(
            collectionId,
            files.map((file) => file.id),
        );

        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            for (const file of files) {
                tx.run(
                    `UPDATE "download_file"
                     SET "selected" = 1,
                         "status" = 'pending',
                         "paused_by_user" = 0,
                         "updated_at" = ?,
                         "error" = NULL
                     WHERE "id" = ?`,
                    [timestamp, file.id],
                );
            }
        });
        this.bumpPathOwnershipVersion();

        return files.map((file) => file.id);
    }

    public syncFileDownloadedBytes(fileId: string) {
        const row = this.kd.lib.db.get<{ downloaded: number | null }>(
            `SELECT SUM("downloaded_bytes") AS "downloaded"
             FROM "download_chunk"
             WHERE "file_id" = ? AND "status" = 'completed'`,
            [fileId],
        );
        const file = this.getFile(fileId);
        if (!file) {
            return;
        }
        const downloaded = Math.min(file.size, Math.max(0, Number(row?.downloaded ?? 0)));
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "downloaded_bytes" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [downloaded, nowIso(), fileId],
        );
    }

    public syncWorkuploadDownloadedBytes(fileId: string) {
        const row = this.kd.lib.db.get<{ downloaded: number | null }>(
            `SELECT MAX("downloaded_bytes") AS "downloaded"
             FROM "download_chunk"
             WHERE "file_id" = ?`,
            [fileId],
        );
        const file = this.getFile(fileId);
        if (!file) {
            return;
        }
        const downloaded = Math.min(file.size, Math.max(0, Number(row?.downloaded ?? 0)));
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "downloaded_bytes" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [downloaded, nowIso(), fileId],
        );
    }

    public syncScaledDownloadedBytes(fileId: string, sourceTotal: number, displayTotal: number) {
        const row = this.kd.lib.db.get<{ downloaded: number | null }>(
            `SELECT SUM("downloaded_bytes") AS "downloaded"
             FROM "download_chunk"
             WHERE "file_id" = ? AND "status" = 'completed'`,
            [fileId],
        );
        const file = this.getFile(fileId);
        if (!file) {
            return;
        }
        const sourceDownloaded = Math.max(0, Number(row?.downloaded ?? 0));
        const scaled =
            sourceTotal <= 0 ? 0 : Math.floor((sourceDownloaded / sourceTotal) * displayTotal);
        const downloaded = Math.min(file.size, Math.max(0, scaled));
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "downloaded_bytes" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [downloaded, nowIso(), fileId],
        );
    }

    public updateZipEntryJson(fileId: string, meta: ZipEntryStoredMeta) {
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "zip_entry_json" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [JSON.stringify(meta), nowIso(), fileId],
        );
    }

    public updateWorkuploadRangeSupported(fileId: string, rangeSupported: boolean) {
        const file = this.getFile(fileId);
        if (!file) {
            return;
        }
        const meta: WorkuploadFileSourceMeta = {
            ...parseWorkuploadFileSourceMeta(file.sourceMetaJson),
            rangeSupported,
        };
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "source_meta_json" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [JSON.stringify(meta), nowIso(), fileId],
        );
    }

    /** Applies a fresh probe of a direct URL after the remote file changed. */
    public updateDirectRemote(
        fileId: string,
        remote: { size: number; segmentSize: number; sourceMetaJson: string },
    ) {
        const file = this.getFile(fileId);
        const collection = file ? this.getCollection(file.collectionId) : null;
        if (!file || !collection) {
            return;
        }
        const tree = parseTree(collection.treeJson);
        for (const entry of tree.entries) {
            if (entry.kind === "file" && entry.node.id === file.remoteId) {
                (entry.node as FileNode).size = remote.size;
            }
        }
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_file"
                 SET "size" = ?, "source_meta_json" = ?, "updated_at" = ?
                 WHERE "id" = ?`,
                [remote.size, remote.sourceMetaJson, timestamp, fileId],
            );
            tx.run(
                `UPDATE "download_collection"
                 SET "segment_size" = ?, "tree_json" = ?, "updated_at" = ?
                 WHERE "id" = ?`,
                [
                    requireSegmentSize(remote.segmentSize),
                    JSON.stringify(tree),
                    timestamp,
                    collection.id,
                ],
            );
        });
    }

    /** Save targets of every file not finalized yet, for picking collision-free names. */
    public listUnfinishedFileTargets() {
        return this.kd.lib.db.all<{
            collectionId: string;
            savePath: string;
            path: string;
            asciiFilenames: number;
        }>(
            `SELECT c."id" AS "collectionId", c."save_path" AS "savePath", f."path" AS "path",
                    c."ascii_filenames" AS "asciiFilenames"
             FROM "download_file" f
             JOIN "download_collection" c ON c."id" = f."collection_id"
             WHERE f."status" != 'completed'`,
        );
    }

    /** Save targets of selected unfinished files actively owned by a download. */
    public listSelectedUnfinishedFileTargets() {
        return this.kd.lib.db.all<{
            collectionId: string;
            savePath: string;
            path: string;
            asciiFilenames: number;
        }>(
            `SELECT c."id" AS "collectionId", c."save_path" AS "savePath", f."path" AS "path",
                    c."ascii_filenames" AS "asciiFilenames"
             FROM "download_file" f
             JOIN "download_collection" c ON c."id" = f."collection_id"
             WHERE f."selected" = 1 AND f."status" != 'completed'`,
        );
    }

    public listStandaloneCollectionSavePaths() {
        return this.kd.lib.db.all<{
            id: string;
            savePath: string;
        }>(
            `SELECT "id" AS "id", "save_path" AS "savePath"
             FROM "download_collection"
             WHERE "bundle_id" IS NULL`,
        );
    }

    public updateCollectionSavePath(collectionId: string, savePath: string) {
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_collection"
                 SET "save_path" = ?, "updated_at" = ?
                 WHERE "id" = ?`,
                [savePath, nowIso(), collectionId],
            );
            this.recomputeCollectionStatus(collectionId);
            this.clearRelocationPlan(collectionId);
        });
        this.bumpPathOwnershipVersion();
    }

    public updateBundleSavePaths(
        bundleId: string,
        bundleSavePath: string,
        childSavePaths: Array<{ collectionId: string; savePath: string }>,
    ) {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(
                `UPDATE "download_bundle"
                 SET "save_path" = ?, "updated_at" = ?
                 WHERE "id" = ?`,
                [bundleSavePath, timestamp, bundleId],
            );
            for (const child of childSavePaths) {
                tx.run(
                    `UPDATE "download_collection"
                     SET "save_path" = ?, "updated_at" = ?
                     WHERE "id" = ? AND "bundle_id" = ?`,
                    [child.savePath, timestamp, child.collectionId, bundleId],
                );
            }
            this.clearRelocationPlan(bundleId);
        });
        this.bumpPathOwnershipVersion();
    }

    public resetFileProgress(fileId: string) {
        const timestamp = nowIso();
        this.kd.lib.db.transaction((tx) => {
            tx.run(`DELETE FROM "download_chunk" WHERE "file_id" = ?`, [fileId]);
            tx.run(
                `UPDATE "download_file"
                 SET "downloaded_bytes" = 0, "updated_at" = ?, "error" = NULL
                 WHERE "id" = ?`,
                [timestamp, fileId],
            );
        });
    }

    public deleteAllChunksForFile(fileId: string) {
        this.kd.lib.db.run(`DELETE FROM "download_chunk" WHERE "file_id" = ?`, [fileId]);
    }

    public addFileDownloadedBytes(fileId: string, bytes: number) {
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "downloaded_bytes" = MIN("size", "downloaded_bytes" + ?), "updated_at" = ?
             WHERE "id" = ?`,
            [bytes, nowIso(), fileId],
        );
    }

    public setFileDownloadedBytes(fileId: string, bytes: number) {
        const file = this.getFile(fileId);
        if (!file) {
            return;
        }
        const downloaded = Math.min(file.size, Math.max(0, bytes));
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "downloaded_bytes" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            [downloaded, nowIso(), fileId],
        );
    }

    public completeFile(fileId: string) {
        this.kd.lib.db.run(
            `UPDATE "download_file"
             SET "status" = 'completed',
                 "downloaded_bytes" = "size",
                 "updated_at" = ?,
                 "error" = NULL
             WHERE "id" = ? AND "status" != 'completed'`,
            [nowIso(), fileId],
        );
        this.bumpPathOwnershipVersion();
    }

    public deleteCollection(collectionId: string) {
        this.kd.lib.db.run(`DELETE FROM "download_collection" WHERE "id" = ?`, [collectionId]);
        this.treeCache.delete(collectionId);
        this.bumpPathOwnershipVersion();
    }

    public recomputeCollectionStatus(collectionId: string) {
        const collection = this.getCollection(collectionId);
        if (!collection || collection.status === "paused" || collection.status === "expired") {
            return;
        }

        const state = this.kd.lib.db.get<{
            pending: number;
            downloading: number;
            inflating: number;
            paused: number;
            completed: number;
            error: number;
        }>(
            `SELECT EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'pending'
                    ) AS "pending",
                    EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'downloading'
                    ) AS "downloading",
                    EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'inflating'
                    ) AS "inflating",
                    EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'paused'
                    ) AS "paused",
                    EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'completed'
                    ) AS "completed",
                    EXISTS(
                        SELECT 1 FROM "download_file"
                        WHERE "collection_id" = ? AND "selected" = 1 AND "status" = 'error'
                    ) AS "error"`,
            [collectionId, collectionId, collectionId, collectionId, collectionId, collectionId],
        );
        const pending = state?.pending === 1;
        const downloading = state?.downloading === 1;
        const inflating = state?.inflating === 1;
        const paused = state?.paused === 1;
        const completed = state?.completed === 1;
        const error = state?.error === 1;
        if (!pending && !downloading && !inflating && !paused && !completed && !error) {
            this.markCollectionStatus(collectionId, "completed");
            return;
        }
        if (completed && !pending && !downloading && !inflating && !paused && !error) {
            this.markCollectionStatus(collectionId, "completed");
            return;
        }
        if (downloading) {
            this.markCollectionStatus(collectionId, "downloading");
            return;
        }
        if (inflating) {
            this.markCollectionStatus(collectionId, "inflating");
            return;
        }
        if (paused && !pending && !error) {
            this.markCollectionStatus(collectionId, "paused");
            return;
        }
        if (error && !pending && !paused) {
            this.markCollectionStatus(collectionId, "error");
            return;
        }

        this.markCollectionStatus(collectionId, "queued");
    }

    /** Unselected files are skipped until included, so including one re-checks the selection. */
    private assertIncludedPathsUnique(collectionId: string, includedIds: string[]) {
        const collection = this.getCollection(collectionId);
        if (!collection || !usesMegaNodeTree(collection.provider)) {
            return;
        }
        const included = new Set(includedIds);
        this.assertUniqueDownloadPaths(
            this.listFiles(collectionId)
                .filter((file) => file.selected === 1 || included.has(file.id))
                .map((file) => file.path),
            collection.asciiFilenames === 1,
        );
    }

    private assertUniqueDownloadPaths(paths: string[], asciiFilenames: boolean) {
        const targets = new Map<string, string>();
        for (const filePath of paths) {
            const target = this.kd.lib.fs
                .getSafeRelativePath(filePath, { asciiFilenames })
                .toLowerCase();
            const previous = targets.get(target);
            if (previous !== undefined) {
                throw new Error(
                    `Download paths collide after sanitization: "${previous}" and "${filePath}".`,
                );
            }
            targets.set(target, filePath);
        }
    }

    private buildChunks(collection: DownloadCollectionRow, file: DownloadFileRow) {
        const storedByIndex = new Map(
            this.kd.lib.db
                .all<DownloadChunkRow>(
                    `SELECT "collection_id" AS "collectionId",
                            "file_id" AS "fileId",
                            "chunk_index" AS "chunkIndex",
                            "offset",
                            "size",
                            "status",
                            "downloaded_bytes" AS "downloadedBytes",
                            "attempts",
                            "updated_at" AS "updatedAt",
                            "error"
                     FROM "download_chunk"
                     WHERE "file_id" = ?
                       AND "status" IN ('pending', 'downloading', 'completed', 'error')
                     ORDER BY "chunk_index" ASC`,
                    [file.id],
                )
                .map((chunk) => [chunk.chunkIndex, chunk]),
        );

        if (
            collection.provider === "workupload" ||
            (collection.provider === "direct" &&
                readRangeSupported(collection.provider, file.sourceMetaJson) !== true)
        ) {
            if (file.size <= 0) {
                return [];
            }
            const stored = storedByIndex.get(0);
            if (stored) {
                return [
                    {
                        ...stored,
                        collectionId: collection.id,
                        fileId: file.id,
                        offset: 0,
                        size: file.size,
                    },
                ];
            }
            return [
                {
                    collectionId: collection.id,
                    fileId: file.id,
                    chunkIndex: 0,
                    offset: 0,
                    size: file.size,
                    status: "pending" as const,
                    downloadedBytes: 0,
                    attempts: 0,
                    updatedAt: file.updatedAt,
                    error: null,
                },
            ];
        }

        if (file.sourceKind === "zip_entry") {
            if (file.size <= 0) {
                return [];
            }

            const meta = tryParseZipEntryMeta(file.zipEntryJson);
            if (meta && typeof meta.dataOffset === "number" && supportsZipEntryPoolDownload(meta)) {
                const spans = buildZipEntrySegmentChunks(
                    meta.dataOffset,
                    meta.compressedSize,
                    requireSegmentSize(collection.segmentSize),
                    meta.archiveSize,
                );
                return spans.map((span) => {
                    const stored = storedByIndex.get(span.chunkIndex);
                    if (stored) {
                        return {
                            ...stored,
                            collectionId: collection.id,
                            fileId: file.id,
                            offset: span.offset,
                            size: span.size,
                        };
                    }
                    return {
                        collectionId: collection.id,
                        fileId: file.id,
                        chunkIndex: span.chunkIndex,
                        offset: span.offset,
                        size: span.size,
                        status: "pending" as const,
                        downloadedBytes: 0,
                        attempts: 0,
                        updatedAt: file.updatedAt,
                        error: null,
                    };
                });
            }

            const stored = storedByIndex.get(0);
            if (stored) {
                return [
                    {
                        ...stored,
                        collectionId: collection.id,
                        fileId: file.id,
                        offset: 0,
                        size: file.size,
                    },
                ];
            }
            return [
                {
                    collectionId: collection.id,
                    fileId: file.id,
                    chunkIndex: 0,
                    offset: 0,
                    size: file.size,
                    status: "pending" as const,
                    downloadedBytes: 0,
                    attempts: 0,
                    updatedAt: file.updatedAt,
                    error: null,
                },
            ];
        }

        if (usesMegaChunkLayout(collection.provider)) {
            return transferChunkSizes(file.size).map((chunk, chunkIndex) => {
                const stored = storedByIndex.get(chunkIndex);
                if (stored && stored.offset === chunk.start && stored.size === chunk.size) {
                    return {
                        ...stored,
                        collectionId: collection.id,
                        fileId: file.id,
                        offset: chunk.start,
                        size: chunk.size,
                    };
                }
                return {
                    collectionId: collection.id,
                    fileId: file.id,
                    chunkIndex,
                    offset: chunk.start,
                    size: chunk.size,
                    status: "pending" as const,
                    downloadedBytes: 0,
                    attempts: 0,
                    updatedAt: file.updatedAt,
                    error: null,
                };
            });
        }

        const segmentSize = requireSegmentSize(collection.segmentSize);

        return Array.from({ length: getChunkCount(file.size, segmentSize) }, (_, chunkIndex) => {
            const offset = chunkIndex * segmentSize;
            const size = Math.min(segmentSize, file.size - offset);
            const stored = storedByIndex.get(chunkIndex);
            if (stored) {
                return {
                    ...stored,
                    collectionId: collection.id,
                    fileId: file.id,
                    offset,
                    size,
                };
            }

            return {
                collectionId: collection.id,
                fileId: file.id,
                chunkIndex,
                offset,
                size,
                status: "pending" as const,
                downloadedBytes: 0,
                attempts: 0,
                updatedAt: file.updatedAt,
                error: null,
            };
        });
    }

    private buildItem(collection: DownloadCollectionRow): DownloadItem {
        const progress: Record<string, FileProgress> = {};
        const summary = { transferredBytes: 0, totalBytes: 0, completedFiles: 0, totalFiles: 0 };
        const activeTransferControls: Array<"pause" | "stop" | undefined> = [];
        for (const file of this.listFiles(collection.id)) {
            const rangeSupported = readRangeSupported(collection.provider, file.sourceMetaJson);
            const transferControl =
                rangeSupported === undefined ? undefined : rangeSupported ? "pause" : "stop";
            progress[file.path] = {
                fileId: file.id,
                path: file.path,
                status: file.status,
                downloaded: file.downloadedBytes,
                size: file.size,
                selected: file.selected === 1,
                completedElsewhere: file.completedElsewhere === 1 ? true : undefined,
                error: file.error ?? undefined,
                transferControl,
            };
            if (file.selected === 1) {
                if (
                    ((collection.status === "downloading" || collection.status === "inflating") &&
                        (file.status === "downloading" || file.status === "inflating")) ||
                    (collection.status === "paused" &&
                        file.status === "paused" &&
                        (transferControl !== undefined || file.downloadedBytes > 0))
                ) {
                    activeTransferControls.push(transferControl);
                }
                summary.transferredBytes += file.downloadedBytes;
                summary.totalBytes += file.size;
                summary.totalFiles += 1;
                if (file.status === "completed") {
                    summary.completedFiles += 1;
                }
            }
        }

        return {
            id: collection.id,
            collection: rowToCollection(
                collection,
                this.treeCache.get(collection.id, collection.treeJson),
            ),
            savePath: collection.savePath,
            progress,
            summary,
            status: collection.status,
            createdAt: Date.parse(collection.createdAt),
            updatedAt: Date.parse(collection.updatedAt),
            elapsedMs: collection.elapsedMs,
            error: collection.error ?? undefined,
            pauseReason:
                collection.status === "paused"
                    ? parsePauseReason(collection.pauseReasonJson)
                    : undefined,
            transferControl: usesRangeDependentControl(collection.provider)
                ? aggregateTransferControls(activeTransferControls)
                : undefined,
        };
    }

    private buildBundleItem(bundle: DownloadBundleRow): DownloadItem {
        const collections = this.listBundleCollections(bundle.id);
        const manifest = JSON.parse(bundle.manifestJson) as {
            selectedPaths?: string[];
            splitFiles: Array<{
                path: string;
                size: number;
                pieces: Array<{ remoteFileId: string; length: number }>;
            }>;
        };
        const physicalByRemoteId = new Map<string, DownloadFileRow>();
        for (const file of this.listBundleFiles(bundle.id)) {
            if (file.selected !== 1) continue;
            physicalByRemoteId.set(file.remoteId, file);
        }
        const progress: Record<string, FileProgress> = {};
        const summary = { transferredBytes: 0, totalBytes: 0, completedFiles: 0, totalFiles: 0 };
        const mappedRemoteIds = new Set<string>();
        for (const logical of manifest.splitFiles) {
            logical.pieces.forEach((piece) => mappedRemoteIds.add(piece.remoteFileId));
            if (manifest.selectedPaths && !manifest.selectedPaths.includes(logical.path)) continue;
            const files = logical.pieces
                .map((piece) => physicalByRemoteId.get(piece.remoteFileId))
                .filter((file): file is DownloadFileRow => file != null);
            if (files.length === 0) continue;
            const downloaded = downloadedForSplit(logical, physicalByRemoteId);
            const status = aggregateDownloadPieceStatus(files);
            progress[logical.path] = {
                fileId: `${files[0].id}::extended::${encodeURIComponent(logical.path)}`,
                path: logical.path,
                status,
                downloaded,
                size: logical.size,
                selected: true,
                error: files.find((file) => file.error)?.error ?? undefined,
            };
            summary.transferredBytes += downloaded;
            summary.totalBytes += logical.size;
            summary.totalFiles += 1;
            if (status === "completed") summary.completedFiles += 1;
        }
        for (const file of physicalByRemoteId.values()) {
            if (mappedRemoteIds.has(file.remoteId)) continue;
            progress[file.path] = {
                fileId: file.id,
                path: file.path,
                status: file.status,
                downloaded: file.downloadedBytes,
                size: file.size,
                selected: true,
                error: file.error ?? undefined,
            };
            summary.transferredBytes += file.downloadedBytes;
            summary.totalBytes += file.size;
            summary.totalFiles += 1;
            if (file.status === "completed") summary.completedFiles += 1;
        }
        return {
            id: bundle.id,
            collection: {
                shareId: bundle.id,
                name: bundle.name,
                expires: bundle.expires,
                segmentSize: collections[0]?.segmentSize ?? 16 * 1024 * 1024,
                passwordProtected: bundle.passwordPlain != null,
                provider: "extended",
                tree: this.treeCache.get(bundle.id, bundle.treeJson),
            },
            savePath: bundle.savePath,
            progress,
            summary,
            status: computeBundleStatus(collections, bundle.status),
            createdAt: Date.parse(bundle.createdAt),
            updatedAt: Math.max(
                Date.parse(bundle.updatedAt),
                ...collections.map((collection) => Date.parse(collection.updatedAt)),
            ),
            elapsedMs: collections.reduce((sum, collection) => sum + collection.elapsedMs, 0),
            error:
                collections.find(
                    (collection) =>
                        collection.status === "error" || collection.status === "expired",
                )?.error ??
                bundle.error ??
                undefined,
        };
    }
}

function computeBundleStatus(
    collections: Array<{ status: DownloadStatus }>,
    bundleStatus: DownloadStatus,
): DownloadStatus {
    if (
        collections.some(
            (collection) => collection.status === "error" || collection.status === "expired",
        )
    ) {
        return "error";
    }
    if (
        collections.length > 0 &&
        collections.every((collection) => collection.status === "completed")
    ) {
        return bundleStatus;
    }
    if (collections.some((collection) => collection.status === "downloading")) {
        return "downloading";
    }
    return bundleStatus;
}

function downloadedForSplit(
    logical: {
        size: number;
        pieces: Array<{ remoteFileId: string; length: number }>;
    },
    physicalByRemoteId: Map<string, DownloadFileRow>,
) {
    return Math.min(
        logical.size,
        logical.pieces.reduce((sum, piece) => {
            const file = physicalByRemoteId.get(piece.remoteFileId);
            if (!file || file.size === 0) return sum;
            return sum + Math.floor(piece.length * Math.min(1, file.downloadedBytes / file.size));
        }, 0),
    );
}

function aggregateDownloadPieceStatus(files: DownloadFileRow[]): FileDownloadStatus {
    if (files.some((file) => file.status === "error")) return "error";
    if (files.every((file) => file.status === "completed")) return "completed";
    if (files.some((file) => file.status === "downloading")) return "downloading";
    if (files.some((file) => file.status === "paused")) return "paused";
    return "pending";
}

function aggregateTransferControls(controls: Array<"pause" | "stop" | undefined>) {
    if (controls.some((control) => control === "stop")) {
        return "stop" as const;
    }
    if (controls.length === 0 || controls.some((control) => control === undefined)) {
        return undefined;
    }
    return "pause" as const;
}

function bundleSelectSql() {
    return `SELECT "id",
                   "source_input" AS "sourceInput",
                   "password_plain" AS "passwordPlain",
                   "name",
                   "tree_json" AS "treeJson",
                   "manifest_json" AS "manifestJson",
                   "save_path" AS "savePath",
                   "status",
                   "expires",
                   "created_at" AS "createdAt",
                   "updated_at" AS "updatedAt",
                   "error"
            FROM "download_bundle"`;
}

/** transfer.it and Mega files use fixed MEGA CDN chunk sizes instead of the collection segment size. */
function usesMegaChunkLayout(provider: DownloadProvider | undefined) {
    return provider === "transfer" || provider === "mega";
}

/**
 * Trees built from MEGA nodes can hold siblings that only differ before sanitization, so the
 * selected target paths are checked before they could overwrite each other.
 */
function usesMegaNodeTree(provider: DownloadProvider | undefined) {
    return provider === "transfer" || provider === "mega";
}

export function parsePauseReason(json: string | null): DownloadPauseReason | undefined {
    if (!json) {
        return undefined;
    }
    let parsed: Partial<DownloadPauseReason>;
    try {
        parsed = JSON.parse(json) as Partial<DownloadPauseReason>;
    } catch {
        return undefined;
    }
    if (
        parsed.kind !== "megaQuota" ||
        typeof parsed.pausedAt !== "number" ||
        (parsed.resumeAt !== null && typeof parsed.resumeAt !== "number")
    ) {
        return undefined;
    }
    return { kind: "megaQuota", pausedAt: parsed.pausedAt, resumeAt: parsed.resumeAt };
}
