import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { pathExists } from "@main/lib/asar-safe-fs";
import { SAVE_PATH_STOP_CONFIRMATION_REQUIRED } from "@shared/download-errors";
import type { DirNode } from "@shared/types";
import fse from "fs-extra";
import originalFs from "original-fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KioskDownloader } from "../..";
import type { DownloadRepository } from "./repository";
import type { DownloadScheduler } from "./scheduler";
import type { LoadedDirectCollection, LoadedKioskCollection } from "./types";

import { DownloadService } from ".";
import { DatabaseClient } from "../../lib/db/client";
import { FS } from "../../lib/fs";
import { showOpenDialog } from "../util";
import { BundleReassemblyCoordinator } from "./bundle-reassembly-coordinator";
import { getBundleTempDirName, getPartDigestPath, getStagingPartPath } from "./part-file";
import { encodeDownloadTransfer } from "./transfer-format";

vi.mock("electron/main", () => ({ app: {} }));
vi.mock("electron", () => ({ shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }));
vi.mock("../util", () => ({ showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }));

type ServiceInternals = {
    repository: DownloadRepository;
    scheduler: DownloadScheduler;
    reassemblyCoordinators: Map<string, BundleReassemblyCoordinator>;
    handleCollectionUpdate(collectionId: string): Promise<void>;
};

let tempDir: string;

beforeEach(async () => {
    tempDir = await fse.mkdtemp(path.join(os.tmpdir(), "kd-change-save-path-"));
});

afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fse.remove(tempDir);
});

async function createServiceHarness() {
    const db = new DatabaseClient(":memory:");
    await db.reconcile();
    const sentChanges: unknown[] = [];
    const settingGet = vi.fn(async (_key: unknown) => false);
    const kd = {
        logger: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
        },
        lib: {
            db,
            fs: new FS({} as KioskDownloader),
        },
        ipc: {
            sendToMainWindow: vi.fn((_channel: string, payload: unknown) => {
                sentChanges.push(payload);
            }),
        },
        setting: {
            get: settingGet,
            getDownloadSavePath: vi.fn(async () => tempDir),
            set: vi.fn(async () => undefined),
        },
        service: {
            transfer: {
                getRequestPoolUsageSum: vi.fn(() => undefined),
                syncMainWindowProgressBar: vi.fn(),
                refreshPowerSaveBlock: vi.fn(async () => undefined),
            },
            mega: {
                getSessionId: vi.fn(() => null),
            },
        },
    } as unknown as KioskDownloader;

    const service = new DownloadService(kd);
    const internals = service as unknown as ServiceInternals;
    return { kd, db, service, internals, sentChanges, settingGet };
}

function makeLoadedKioskCollection(
    shareId: string,
    name: string,
    files: Array<{ id: string; name: string; size: number; dir?: string }>,
): LoadedKioskCollection {
    const rootEntries: DirNode["entries"] = [];
    const dirMap = new Map<string, DirNode>();
    for (const file of files) {
        const entry = {
            kind: "file" as const,
            node: {
                type: "file" as const,
                id: file.id,
                name: file.name,
                size: file.size,
            },
        };
        if (!file.dir) {
            rootEntries.push(entry);
            continue;
        }
        let dir = dirMap.get(file.dir);
        if (!dir) {
            dir = { type: "dir", id: `dir-${file.dir}`, name: file.dir, entries: [] };
            dirMap.set(file.dir, dir);
            rootEntries.push({ kind: "dir", node: dir });
        }
        dir.entries.push(entry);
    }

    return {
        provider: "kiosk",
        cat: "",
        rootId: "root",
        passwordProtected: false,
        collection: {
            shareId,
            name,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            segmentSize: 1024,
            passwordProtected: false,
            provider: "kiosk",
            tree: {
                type: "dir",
                id: "root",
                name: "",
                entries: rootEntries,
            },
        },
    };
}

describe("DownloadService.changeSavePath", () => {
    it("moves completed files and partial artifacts while preserving paused state and skipping completedElsewhere files", async () => {
        const { service, internals, db } = await createServiceHarness();
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const loaded = makeLoadedKioskCollection("share-1", "Pack", [
            { id: "f-done", name: "done.bin", size: 5, dir: "nested" },
            { id: "f-part", name: "partial.bin", size: 20, dir: "nested" },
            { id: "f-zip", name: "entry.bin", size: 30 },
            { id: "f-elsewhere", name: "remote-done.bin", size: 10 },
        ]);
        const collectionId = internals.repository.insertDownload({
            loaded,
            url: "https://kiosk.ac/c/share-1",
            savePath: oldDir,
            selectedPaths: [
                "nested/done.bin",
                "nested/partial.bin",
                "entry.bin",
                "remote-done.bin",
            ],
            asciiFilenames: false,
            startPaused: true,
        });
        const files = internals.repository.listFiles(collectionId);
        const doneFile = files.find((f) => f.remoteId === "f-done")!;
        const partFile = files.find((f) => f.remoteId === "f-part")!;
        const elsewhereFile = files.find((f) => f.remoteId === "f-elsewhere")!;

        internals.repository.completeFile(doneFile.id);
        internals.repository.pauseFile(partFile.id);
        db.run(
            `UPDATE "download_file" SET "status" = 'completed', "completed_elsewhere" = 1 WHERE "id" = ?`,
            [elsewhereFile.id],
        );

        const oldDone = path.join(oldDir, "nested", "done.bin");
        const oldPart = path.join(oldDir, "nested", "partial.bin.part");
        const oldPartCrc = getPartDigestPath(oldPart);
        const oldZipStaging = getStagingPartPath(path.join(oldDir, "entry.bin.part"));
        const oldZipStagingCrc = getPartDigestPath(oldZipStaging);
        await fse.outputFile(oldDone, "hello");
        await fse.outputFile(oldPart, "part-bytes");
        await fse.outputFile(oldPartCrc, "crc1");
        await fse.outputFile(oldZipStaging, "zip-z");
        await fse.outputFile(oldZipStagingCrc, "crc2");

        const updated = await service.changeSavePath(collectionId, newDir);

        expect(updated?.savePath).toBe(path.resolve(newDir));
        expect(updated?.status).toBe("paused");
        expect(internals.repository.getFile(partFile.id)?.pausedByUser).toBe(1);

        expect(await fse.readFile(path.join(newDir, "nested", "done.bin"), "utf8")).toBe("hello");
        expect(await fse.readFile(path.join(newDir, "nested", "partial.bin.part"), "utf8")).toBe(
            "part-bytes",
        );
        expect(
            await fse.readFile(
                getPartDigestPath(path.join(newDir, "nested", "partial.bin.part")),
                "utf8",
            ),
        ).toBe("crc1");
        expect(
            await fse.readFile(getStagingPartPath(path.join(newDir, "entry.bin.part")), "utf8"),
        ).toBe("zip-z");
        expect(
            await fse.readFile(
                getPartDigestPath(getStagingPartPath(path.join(newDir, "entry.bin.part"))),
                "utf8",
            ),
        ).toBe("crc2");
        expect(await pathExists(oldDone)).toBe(false);
        expect(await pathExists(path.join(oldDir, "nested"))).toBe(false);
        expect(await pathExists(oldDir)).toBe(true);
    });

    it("suspends an active collection, moves files, and resumes scheduling automatically", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "active-old");
        const newDir = path.join(tempDir, "active-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const loaded = makeLoadedKioskCollection("share-2", "Active", [
            { id: "f1", name: "movie.bin", size: 100 },
        ]);
        const collectionId = internals.repository.insertDownload({
            loaded,
            url: "https://kiosk.ac/c/share-2",
            savePath: oldDir,
            selectedPaths: ["movie.bin"],
            asciiFilenames: false,
            startPaused: false,
        });
        internals.repository.markCollectionStatus(collectionId, "downloading");
        await fse.outputFile(path.join(oldDir, "movie.bin.part"), "partial");

        const suspend = internals.scheduler.suspendCollection.bind(internals.scheduler);
        const suspendSpy = vi
            .spyOn(internals.scheduler, "suspendCollection")
            .mockImplementationOnce(async (id) => {
                await suspend(id);
                throw new Error("suspension failed");
            });
        vi.spyOn(internals.scheduler, "requestSchedule").mockImplementation(() => {});
        const resumeSpy = vi.spyOn(internals.scheduler, "resumeSuspendedCollection");

        await expect(service.changeSavePath(collectionId, newDir)).rejects.toThrow(
            "suspension failed",
        );
        expect(resumeSpy).toHaveBeenCalledWith(collectionId, true);
        expect(internals.repository.getCollection(collectionId)?.savePath).toBe(oldDir);
        resumeSpy.mockClear();

        const updated = await service.changeSavePath(collectionId, newDir);

        expect(suspendSpy).toHaveBeenCalledWith(collectionId);
        expect(resumeSpy).toHaveBeenCalledWith(collectionId, true);
        expect(updated?.savePath).toBe(path.resolve(newDir));
        expect(await fse.readFile(path.join(newDir, "movie.bin.part"), "utf8")).toBe("partial");
    });

    it("aborts without modifying disk or DB when another unfinished collection targets the same path", async () => {
        const { service, internals } = await createServiceHarness();
        const dirA = path.join(tempDir, "dir-a");
        const dirB = path.join(tempDir, "dir-b");
        await fse.ensureDir(dirA);
        await fse.ensureDir(dirB);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-a", "A", [
                { id: "fa", name: "same.bin", size: 50 },
            ]),
            url: "https://kiosk.ac/c/share-a",
            savePath: dirA,
            selectedPaths: ["same.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-b", "B", [
                { id: "fb", name: "same.bin", size: 50 },
            ]),
            url: "https://kiosk.ac/c/share-b",
            savePath: dirB,
            selectedPaths: ["same.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await fse.outputFile(path.join(dirA, "same.bin.part"), "from-a");

        await expect(service.changeSavePath(colA, dirB)).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );
        expect(internals.repository.getCollection(colA)?.savePath).toBe(dirA);
        expect(await fse.readFile(path.join(dirA, "same.bin.part"), "utf8")).toBe("from-a");
        expect(await pathExists(path.join(dirB, "same.bin.part"))).toBe(false);
    });

    it("relocates an extended bundle including kdtmp, reassembly progress, and already-published pack files", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "bundle-old");
        const newDir = path.join(tempDir, "bundle-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "12345678-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const piece0Data = Buffer.from("AAAA");
        const piece1Data = Buffer.from("BBBB");
        const splitSha = createHash("sha256")
            .update(Buffer.concat([piece0Data, piece1Data]))
            .digest("hex");
        const packEntryData = Buffer.from("PACK!");
        const packSha = createHash("sha256").update(packEntryData).digest("hex");

        const manifest = {
            renames: {},
            selectedPaths: ["big.bin", "packed.txt", "plain.txt"],
            splitFiles: [
                {
                    path: "big.bin",
                    size: piece0Data.length + piece1Data.length,
                    sha256: splitSha,
                    pieces: [
                        { sourceIndex: 0, remoteFileId: "piece-0", offset: 0, length: 4 },
                        { sourceIndex: 0, remoteFileId: "piece-1", offset: 4, length: 4 },
                    ],
                },
                {
                    path: "packed.txt",
                    size: packEntryData.length,
                    sha256: packSha,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-0",
                            offset: 0,
                            length: packEntryData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "big.bin", size: 8 } },
                { kind: "file", node: { type: "file", id: "l2", name: "packed.txt", size: 5 } },
                { kind: "file", node: { type: "file", id: "l3", name: "plain.txt", size: 5 } },
            ],
        };

        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:test",
            name: "ExtBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });

        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-ext-0", "ExtBundle (1/1)", [
                { id: "piece-0", name: "piece-0.bin", size: 4 },
                { id: "piece-1", name: "piece-1.bin", size: 4 },
                { id: "pack-0", name: "pack-0.bin", size: 5 },
                { id: "plain-0", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-ext-0",
            savePath: childOldSavePath,
            selectedPaths: ["piece-0.bin", "piece-1.bin", "pack-0.bin", "plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        const childFiles = internals.repository.listFiles(childId);
        internals.repository.completeFile(childFiles.find((f) => f.remoteId === "piece-0")!.id);
        internals.repository.completeFile(childFiles.find((f) => f.remoteId === "pack-0")!.id);

        // Simulate state mid-download: pack-0 was already extracted & deleted, piece-0 was appended
        // into big.bin.part, and piece-1 is still downloading in kdtmp.
        await fse.outputFile(path.join(oldDir, "packed.txt"), packEntryData);
        await fse.outputFile(path.join(oldDir, "big.bin.part"), piece0Data);
        await fse.outputFile(
            path.join(oldDir, "big.bin.part.progress.json"),
            JSON.stringify({ nextIndex: 1, assembledBytes: 4 }),
        );
        await fse.outputFile(path.join(childOldSavePath, "piece-1.bin.part"), "BB");

        const updated = await service.changeSavePath(bundleId, newDir);

        expect(updated?.savePath).toBe(path.resolve(newDir));
        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(path.resolve(newDir));
        expect(internals.repository.listBundleCollections(bundleId)[0]?.savePath).toBe(
            path.join(path.resolve(newDir), tempDirName, "0"),
        );

        expect(await fse.readFile(path.join(newDir, "packed.txt"))).toEqual(packEntryData);
        expect(await fse.readFile(path.join(newDir, "big.bin.part"))).toEqual(piece0Data);
        expect(await pathExists(path.join(newDir, "big.bin.part.progress.json"))).toBe(true);
        expect(
            await fse.readFile(path.join(newDir, tempDirName, "0", "piece-1.bin.part"), "utf8"),
        ).toBe("BB");
        expect(await pathExists(path.join(oldDir, tempDirName))).toBe(false);

        const coordinator = internals.reassemblyCoordinators.get(bundleId);
        expect(coordinator).toBeDefined();
        await coordinator!.whenIdle();
        expect(internals.repository.getBundle(bundleId)?.status).not.toBe("error");

        // Complete piece-1 at the new kdtmp path and verify incremental reassembly finishes cleanly.
        const newPiece1Path = path.join(path.resolve(newDir), tempDirName, "0", "piece-1.bin");
        await fse.outputFile(newPiece1Path, piece1Data);
        const result = await coordinator!.onPieceFileSettled(childId, "piece-1");
        expect(result.publishedPaths).toEqual([path.join(path.resolve(newDir), "big.bin")]);
        expect(await fse.readFile(path.join(newDir, "big.bin"))).toEqual(
            Buffer.concat([piece0Data, piece1Data]),
        );
        expect(coordinator!.isComplete()).toBe(true);
    });

    it("does not move unselected files or part files owned by another download in the same folder", async () => {
        const { service, internals } = await createServiceHarness();
        const sharedDir = path.join(tempDir, "shared");
        const newDir = path.join(tempDir, "moved");
        await fse.ensureDir(sharedDir);
        await fse.ensureDir(newDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-unsel-a", "A", [
                { id: "a1", name: "keep.bin", size: 10 },
                { id: "a2", name: "movie.bin", size: 100 },
            ]),
            url: "https://kiosk.ac/c/share-unsel-a",
            savePath: sharedDir,
            selectedPaths: ["keep.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-unsel-b", "B", [
                { id: "b1", name: "movie.bin", size: 100 },
            ]),
            url: "https://kiosk.ac/c/share-unsel-b",
            savePath: sharedDir,
            selectedPaths: ["movie.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await fse.outputFile(path.join(sharedDir, "keep.bin.part"), "a-part");
        await fse.outputFile(path.join(sharedDir, "movie.bin.part"), "b-part");
        await fse.outputFile(getPartDigestPath(path.join(sharedDir, "movie.bin.part")), "b-crc");

        await service.changeSavePath(colA, newDir);

        expect(await fse.readFile(path.join(newDir, "keep.bin.part"), "utf8")).toBe("a-part");
        expect(await pathExists(path.join(newDir, "movie.bin.part"))).toBe(false);
        expect(await fse.readFile(path.join(sharedDir, "movie.bin.part"), "utf8")).toBe("b-part");
        expect(
            await fse.readFile(getPartDigestPath(path.join(sharedDir, "movie.bin.part")), "utf8"),
        ).toBe("b-crc");
    });

    it("rolls back moved files when updating SQLite save_path fails", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "db-fail-old");
        const newDir = path.join(tempDir, "db-fail-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-dbfail", "DbFail", [
                { id: "f1", name: "data.bin", size: 10 },
            ]),
            url: "https://kiosk.ac/c/share-dbfail",
            savePath: oldDir,
            selectedPaths: ["data.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(oldDir, "data.bin"), "original");

        vi.spyOn(internals.repository, "updateCollectionSavePath").mockImplementationOnce(() => {
            throw new Error("SQLITE_IOERR");
        });

        await expect(service.changeSavePath(colId, newDir)).rejects.toThrow("SQLITE_IOERR");
        expect(internals.repository.getCollection(colId)?.savePath).toBe(oldDir);
        expect(await fse.readFile(path.join(oldDir, "data.bin"), "utf8")).toBe("original");
        expect(await pathExists(path.join(newDir, "data.bin"))).toBe(false);
    });

    it.each(["direct", "finished direct", "bundle", "finished child"])(
        "preserves both locations and stops %s recovery when a rollback is incomplete",
        async (kind) => {
            const { service, internals } = await createServiceHarness();
            const { repository, scheduler } = internals;
            const oldDir = path.join(tempDir, "old");
            const newDir = path.join(tempDir, "new");
            const source = makeLoadedKioskCollection("rollback", "Bundle", [
                { id: "f1", name: "data.bin", size: 8 },
            ]);
            const bundleId =
                kind === "bundle" || kind === "finished child"
                    ? "55554444-1111-2222-3333-444444444444"
                    : undefined;
            const finished = kind === "finished direct" || kind === "finished child";
            if (bundleId) {
                repository.insertBundle({
                    id: bundleId,
                    sourceInput: "kds:rollback",
                    name: "Bundle",
                    treeJson: JSON.stringify(source.collection.tree),
                    manifestJson: JSON.stringify({
                        selectedPaths: ["data.bin"],
                        splitFiles: [],
                        renames: {},
                    }),
                    savePath: oldDir,
                    expires: source.collection.expires,
                    startPaused: false,
                });
            }
            const subdir = bundleId ? path.join(getBundleTempDirName(bundleId), "0") : "";
            const collectionId = repository.insertDownload({
                loaded: bundleId
                    ? source
                    : {
                          provider: "direct",
                          rootId: source.rootId,
                          passwordProtected: false,
                          collection: { ...source.collection, provider: "direct" },
                          fileMeta: {
                              rangeSupported: false,
                              finalUrl: "https://example.com/data.bin",
                          },
                      },
                url: "https://example.com/data.bin",
                savePath: path.join(oldDir, subdir),
                selectedPaths: ["data.bin"],
                asciiFilenames: false,
                bundleId,
                ordinal: 0,
            });
            const id = bundleId ?? collectionId;
            if (finished) {
                repository.completeFile(repository.listFiles(collectionId)[0]!.id);
                repository.markCollectionStatus(collectionId, "completed");
            }
            const file = finished ? "data.bin" : "data.bin.part";
            const src = path.join(oldDir, subdir, file);
            const dest = path.join(newDir, subdir, file);
            await fse.outputFile(src, "original");
            const schedule = vi.spyOn(scheduler, "requestSchedule").mockImplementation(() => {});
            const unsuspend = vi.spyOn(scheduler, "resumeSuspendedCollection");
            vi.spyOn(
                repository,
                bundleId ? "updateBundleSavePaths" : "updateCollectionSavePath",
            ).mockImplementationOnce(() => {
                fse.writeFileSync(src, "replaced");
                throw new Error("SQLITE_BUSY");
            });

            await expect(service.changeSavePath(id, newDir)).rejects.toMatchObject({
                rollbackState: "partial-rollback",
            });
            expect(schedule).not.toHaveBeenCalled();
            expect(repository.listRunnableCollections()).toHaveLength(0);
            expect(repository.getItem(id)?.status).toBe("error");
            expect(repository.getItem(id)?.error).toContain(oldDir);
            expect(repository.getItem(id)?.error).toContain(newDir);
            await service.restoreStartupState();
            expect(repository.getItem(id)?.status).toBe("error");
            await expect(service.resumeCollection(id, { force: true })).rejects.toThrow();
            expect(unsuspend).not.toHaveBeenCalled();
            expect(schedule).not.toHaveBeenCalled();
            expect(await fse.readFile(src, "utf8")).toBe("replaced");
            expect(await fse.readFile(dest, "utf8")).toBe("original");
            await fse.rename(dest, `${dest}.backup`);
            await fse.utimes(src, 1, 1);
            await expect(service.resumeCollection(id, { force: true })).rejects.toThrow();
            expect(unsuspend).not.toHaveBeenCalled();
            await fse.rename(src, path.join(tempDir, "replacement"));
            await fse.rename(`${dest}.backup`, src);
            await service.resumeCollection(id, { force: true });
            expect(repository.getItem(id)?.status).toBe(finished ? "completed" : "queued");
            expect(unsuspend).toHaveBeenCalledWith(collectionId, false);
        },
    );

    it("keeps recovery visible across a failed status write and restart until files and DB are safe", async () => {
        const { service, internals, kd, db } = await createServiceHarness();
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        const src = path.join(oldDir, "data.bin.part");
        const dest = path.join(newDir, "data.bin.part");
        const id = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("recovery", "Recovery", [
                { id: "f1", name: "data.bin", size: 16 },
            ]),
            url: "https://kiosk.ac/c/recovery",
            savePath: oldDir,
            selectedPaths: ["data.bin"],
            asciiFilenames: false,
        });
        await fse.outputFile(src, "original");
        db.run(`CREATE TRIGGER fail_recovery BEFORE UPDATE OF "status" ON "download_collection"
                WHEN NEW."status" = 'error' BEGIN SELECT RAISE(ABORT, 'status unavailable'); END`);
        vi.spyOn(internals.repository, "updateCollectionSavePath").mockImplementationOnce(() => {
            fse.writeFileSync(src, "replaced");
            throw new Error("SQLITE_BUSY");
        });
        const release = vi.spyOn(internals.scheduler, "resumeSuspendedCollection");
        await expect(service.changeSavePath(id, newDir)).rejects.toMatchObject({
            rollbackState: "partial-rollback",
        });
        const [item] = (await service.list()).items;
        expect(item?.status).toBe("error");
        expect(item?.error).toContain(oldDir);
        expect(item?.error).toContain(newDir);
        await expect(service.resumeCollection(id, { force: true })).rejects.toThrow();
        expect(release).not.toHaveBeenCalled();

        const restarted = new DownloadService(kd);
        const { scheduler, repository } = restarted as unknown as ServiceInternals;
        const schedule = vi.spyOn(scheduler, "requestSchedule").mockImplementation(() => {});
        const unsuspend = vi.spyOn(scheduler, "resumeSuspendedCollection");
        await restarted.restoreStartupState();
        expect((await restarted.list()).items[0]?.error).toBe(item?.error);
        expect(await fse.readFile(src, "utf8")).toBe("replaced");
        expect(await fse.readFile(dest, "utf8")).toBe("original");
        await fse.rename(src, `${src}.backup`);
        await fse.rename(dest, src);
        await expect(restarted.resumeCollection(id, { force: true })).rejects.toThrow();
        expect(unsuspend).not.toHaveBeenCalled();
        expect(schedule).not.toHaveBeenCalled();

        const other = repository.insertDownload({
            loaded: makeLoadedKioskCollection("other", "Other", [
                { id: "other", name: "data.bin", size: 4 },
            ]),
            url: "https://kiosk.ac/c/other",
            savePath: path.join(tempDir, "other"),
            selectedPaths: ["data.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await expect(restarted.changeSavePath(other, newDir)).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );
        db.run("DROP TRIGGER fail_recovery");
        await restarted.resumeCollection(id, { force: true });
        expect(repository.getCollection(id)?.status).toBe("queued");
        expect(unsuspend).toHaveBeenCalledWith(id, false);
        expect(schedule).toHaveBeenCalled();
        expect(await fse.readFile(src, "utf8")).toBe("original");
        await restarted.changeSavePath(other, newDir);
        const next = new DownloadService(kd);
        await next.restoreStartupState();
        expect((await next.list()).items.find((entry) => entry.id === id)?.status).toBe("queued");
    });

    it("blocks concurrent save-path changes targeting the same unfinished filename in one folder", async () => {
        const { service, internals } = await createServiceHarness();
        const dirA = path.join(tempDir, "conc-a");
        const dirB = path.join(tempDir, "conc-b");
        const targetDir = path.join(tempDir, "conc-target");
        await fse.ensureDir(dirA);
        await fse.ensureDir(dirB);
        await fse.ensureDir(targetDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-conc-a", "A", [
                { id: "fa", name: "shared.bin", size: 50 },
            ]),
            url: "https://kiosk.ac/c/share-conc-a",
            savePath: dirA,
            selectedPaths: ["shared.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        const colB = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-conc-b", "B", [
                { id: "fb", name: "shared.bin", size: 50 },
            ]),
            url: "https://kiosk.ac/c/share-conc-b",
            savePath: dirB,
            selectedPaths: ["shared.bin"],
            asciiFilenames: false,
            startPaused: true,
        });

        let releaseA!: () => void;
        const aEnteredMove = new Promise<void>((resolve) => {
            const realEnsureDir = fse.ensureDir.bind(fse);
            vi.spyOn(fse, "ensureDir").mockImplementation(async (dir) => {
                await realEnsureDir(dir);
                if (path.resolve(String(dir)) === path.resolve(targetDir)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseA = done;
                    });
                }
            });
        });

        const moveA = service.changeSavePath(colA, targetDir);
        await aEnteredMove;

        await expect(service.changeSavePath(colB, targetDir)).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );

        releaseA();
        const resultA = await moveA;
        expect(resultA?.savePath).toBe(path.resolve(targetDir));
        expect(internals.repository.getCollection(colB)?.savePath).toBe(dirB);
    });

    it("requires explicit confirmation before suspending an active non-resumable direct download", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "direct-old");
        const newDir = path.join(tempDir, "direct-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const loaded: LoadedDirectCollection = {
            provider: "direct",
            rootId: "direct-root",
            passwordProtected: false,
            fileMeta: {
                rangeSupported: false,
                finalUrl: "https://example.com/file.bin",
            },
            collection: {
                shareId: "direct-1",
                name: "file.bin",
                expires: Math.floor(Date.now() / 1000) + 86_400,
                segmentSize: 1024,
                passwordProtected: false,
                provider: "direct",
                tree: {
                    type: "dir",
                    id: "direct-root",
                    name: "",
                    entries: [
                        {
                            kind: "file",
                            node: { type: "file", id: "d1", name: "file.bin", size: 100 },
                        },
                    ],
                },
            },
        };
        const colId = internals.repository.insertDownload({
            loaded,
            url: "https://example.com/file.bin",
            savePath: oldDir,
            selectedPaths: ["file.bin"],
            asciiFilenames: false,
            startPaused: false,
        });
        const fileId = internals.repository.listFiles(colId)[0]!.id;
        internals.repository.markCollectionStatus(colId, "downloading");
        internals.repository.markFileStatus(fileId, "downloading");

        const suspendSpy = vi
            .spyOn(internals.scheduler, "suspendCollection")
            .mockResolvedValue(undefined);
        vi.spyOn(internals.scheduler, "resumeSuspendedCollection").mockImplementation(
            () => undefined,
        );

        await expect(service.changeSavePath(colId, newDir)).rejects.toThrow(
            SAVE_PATH_STOP_CONFIRMATION_REQUIRED,
        );
        expect(suspendSpy).not.toHaveBeenCalled();

        const updated = await service.changeSavePath(colId, newDir, {
            allowResetNonResumable: true,
        });
        expect(suspendSpy).toHaveBeenCalledWith(colId);
        expect(updated?.savePath).toBe(path.resolve(newDir));
    });

    it("restores the bundle coordinator before finalizing when all children finish during suspend", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "bundle-fin-old");
        const newDir = path.join(tempDir, "bundle-fin-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "abcdef12-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const packData = Buffer.from("PACK!");
        const packSha = createHash("sha256").update(packData).digest("hex");
        const plainData = Buffer.from("PLAIN");

        const manifest = {
            renames: {},
            selectedPaths: ["packed.txt", "plain.txt"],
            splitFiles: [
                {
                    path: "packed.txt",
                    size: packData.length,
                    sha256: packSha,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-0",
                            offset: 0,
                            length: packData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "packed.txt", size: 5 } },
                { kind: "file", node: { type: "file", id: "l2", name: "plain.txt", size: 5 } },
            ],
        };

        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:fin",
            name: "FinBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: false,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-fin-0", "FinBundle (1/1)", [
                { id: "pack-0", name: "pack-0.bin", size: 5 },
                { id: "plain-0", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-fin-0",
            savePath: childOldSavePath,
            selectedPaths: ["pack-0.bin", "plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: false,
        });
        const childFiles = internals.repository.listFiles(childId);
        const packFile = childFiles.find((f) => f.remoteId === "pack-0")!;
        const plainFile = childFiles.find((f) => f.remoteId === "plain-0")!;
        internals.repository.completeFile(packFile.id);
        await fse.outputFile(path.join(oldDir, "packed.txt"), packData);
        await fse.outputFile(path.join(childOldSavePath, "plain.txt"), plainData);

        vi.spyOn(internals.scheduler, "suspendCollection").mockImplementation(async () => {
            internals.repository.completeFile(plainFile.id);
            internals.repository.markCollectionStatus(childId, "completed");
        });
        vi.spyOn(internals.scheduler, "resumeSuspendedCollection").mockImplementation(
            () => undefined,
        );

        const updated = await service.changeSavePath(bundleId, newDir);

        expect(updated?.status).toBe("completed");
        expect(updated?.savePath).toBe(path.resolve(newDir));
        expect(await fse.readFile(path.join(newDir, "packed.txt"))).toEqual(packData);
        expect(await fse.readFile(path.join(newDir, "plain.txt"))).toEqual(plainData);
        expect(await pathExists(path.join(newDir, tempDirName))).toBe(false);
    });

    it("verifies pack SHA-256 on restore and never skips pack extraction on fresh coordinators", async () => {
        const { kd, internals } = await createServiceHarness();
        const saveDir = path.join(tempDir, "pack-verify");
        const tempPieceDir = path.join(saveDir, "kdtmp-pack");
        await fse.ensureDir(saveDir);
        await fse.ensureDir(tempPieceDir);

        const expectedData = Buffer.from("REAL!");
        const wrongSameSizeData = Buffer.from("FAKE!");
        const sha = createHash("sha256").update(expectedData).digest("hex");
        const manifest = {
            renames: {},
            selectedPaths: ["entry.txt"],
            splitFiles: [
                {
                    path: "entry.txt",
                    size: expectedData.length,
                    sha256: sha,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-0",
                            offset: 0,
                            length: expectedData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-pack", "Pack", [
                { id: "pack-0", name: "pack-0.bin", size: expectedData.length },
            ]),
            url: "https://kiosk.ac/c/share-pack",
            savePath: tempPieceDir,
            selectedPaths: ["pack-0.bin"],
            asciiFilenames: false,
            ordinal: 0,
            startPaused: true,
        });
        const collections = [internals.repository.getCollection(childId)!];
        const packPath = path.join(tempPieceDir, "pack-0.bin");

        await fse.outputFile(path.join(saveDir, "entry.txt"), wrongSameSizeData);
        await fse.outputFile(packPath, expectedData);
        const fresh = new BundleReassemblyCoordinator(
            kd,
            "b1",
            saveDir,
            manifest,
            collections,
            () => packPath,
        );
        await fresh.onPieceFileSettled(childId, "pack-0");
        expect(await fse.readFile(path.join(saveDir, "entry.txt"))).toEqual(expectedData);

        await fse.outputFile(path.join(saveDir, "entry.txt"), wrongSameSizeData);
        const restored = new BundleReassemblyCoordinator(
            kd,
            "b1",
            saveDir,
            manifest,
            collections,
            () => packPath,
            { restore: true },
        );
        await expect(restored.onPieceFileSettled(childId, "pack-0")).rejects.toThrow(
            "팩 파일이 준비되지 않았습니다",
        );
    });

    it("excludes relocating MEGA collections from quota auto-resume timer until relocation finishes", async () => {
        const { service, internals, settingGet } = await createServiceHarness();
        settingGet.mockImplementation(async (key: unknown) =>
            key === "transfer.megaQuotaAutoResume" ? true : false,
        );
        const oldDir = path.join(tempDir, "mega-old");
        const newDir = path.join(tempDir, "mega-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const colId = internals.repository.insertDownload({
            loaded: {
                provider: "mega",
                rootId: "mega-root",
                passwordProtected: false,
                nodeKeys: new Map([["m1", "node-key"]]),
                collection: {
                    shareId: "mega-1",
                    name: "MegaPack",
                    expires: Math.floor(Date.now() / 1000) + 86_400,
                    segmentSize: 1024,
                    passwordProtected: false,
                    provider: "mega",
                    tree: {
                        type: "dir",
                        id: "mega-root",
                        name: "",
                        entries: [
                            {
                                kind: "file",
                                node: { type: "file", id: "m1", name: "a.bin", size: 10 },
                            },
                        ],
                    },
                },
            },
            url: "https://mega.nz/file/mega-1#key",
            savePath: oldDir,
            selectedPaths: ["a.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.pauseCollection(colId, {
            kind: "megaQuota",
            pausedAt: Date.now() - 10_000,
            resumeAt: Date.now() - 1_000,
        });

        let releaseMove!: () => void;
        const enteredMove = new Promise<void>((resolve) => {
            const realEnsureDir = fse.ensureDir.bind(fse);
            vi.spyOn(fse, "ensureDir").mockImplementation(async (dir) => {
                await realEnsureDir(dir);
                if (path.resolve(String(dir)) === path.resolve(newDir)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseMove = done;
                    });
                }
            });
        });

        const movePromise = service.changeSavePath(colId, newDir);
        await enteredMove;

        await service.scheduleMegaQuotaResume();
        expect(
            (service as unknown as { megaQuotaResumeTimer: unknown }).megaQuotaResumeTimer,
        ).toBeNull();

        releaseMove();
        await movePromise;

        expect(
            (service as unknown as { megaQuotaResumeTimer: unknown }).megaQuotaResumeTimer,
        ).not.toBeNull();
        service.destroy();
    });

    it("rolls back both save_path in SQLite and moved files if status recomputation fails inside onCommit", async () => {
        const { service, internals, db } = await createServiceHarness();
        const oldDir = path.join(tempDir, "tx-old");
        const newDir = path.join(tempDir, "tx-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-tx", "TxFail", [
                { id: "f1", name: "data.bin", size: 8 },
            ]),
            url: "https://kiosk.ac/c/share-tx",
            savePath: oldDir,
            selectedPaths: ["data.bin"],
            asciiFilenames: false,
            startPaused: false,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(oldDir, "data.bin"), "original");

        db.exec(`
            CREATE TRIGGER fail_status_update
            BEFORE UPDATE OF "status" ON "download_collection"
            BEGIN
                SELECT RAISE(ABORT, 'status update blocked');
            END;
        `);

        await expect(service.changeSavePath(colId, newDir)).rejects.toThrow(
            "status update blocked",
        );
        expect(internals.repository.getCollection(colId)?.savePath).toBe(oldDir);
        expect(await fse.readFile(path.join(oldDir, "data.bin"), "utf8")).toBe("original");
        expect(await pathExists(path.join(newDir, "data.bin"))).toBe(false);
    });

    it.each(["file", "folder", "bundle file"])(
        "blocks a conflicting %s inclusion after taking the source ownership snapshot",
        async (kind) => {
            const { service, internals } = await createServiceHarness();
            const { repository, scheduler } = internals;
            const oldDir = path.join(tempDir, "shared");
            const newDir = path.join(tempDir, "new");
            const movingId = repository.insertDownload({
                loaded: makeLoadedKioskCollection("a", "A", [
                    { id: "a", name: "movie.bin", size: 10 },
                ]),
                url: "https://kiosk.ac/c/a",
                savePath: oldDir,
                selectedPaths: ["movie.bin"],
                asciiFilenames: false,
                startPaused: true,
            });
            const bundleId =
                kind === "bundle file" ? "12345678-1111-2222-3333-444444444444" : undefined;
            const other = makeLoadedKioskCollection("b", "B", [
                { id: "b1", name: "keep.bin", size: 4 },
                { id: "b2", name: "movie.bin", size: 10 },
            ]);
            if (bundleId) {
                repository.insertBundle({
                    id: bundleId,
                    sourceInput: "kds:b",
                    name: "B",
                    treeJson: JSON.stringify(other.collection.tree),
                    manifestJson: JSON.stringify({
                        selectedPaths: ["keep.bin"],
                        splitFiles: [],
                        renames: {},
                    }),
                    savePath: oldDir,
                    expires: other.collection.expires,
                    startPaused: true,
                });
            }
            const otherDir = bundleId
                ? path.join(oldDir, getBundleTempDirName(bundleId), "0")
                : oldDir;
            const otherId = repository.insertDownload({
                loaded: other,
                url: "https://kiosk.ac/c/b",
                savePath: otherDir,
                selectedPaths: ["keep.bin"],
                asciiFilenames: false,
                startPaused: true,
                bundleId,
                ordinal: 0,
            });
            const file = repository.listFiles(otherId).find((entry) => entry.path === "movie.bin")!;
            const part = path.join(otherDir, "movie.bin.part");
            vi.spyOn(scheduler, "resumeFile").mockImplementation(() =>
                fse.outputFileSync(part, "B"),
            );
            const realStat = fse.stat.bind(fse);
            let inclusion: Promise<unknown> | undefined;
            vi.spyOn(fse, "stat").mockImplementation(async (target) => {
                if (!inclusion && target === path.join(oldDir, "movie.bin.part")) {
                    inclusion =
                        kind === "folder"
                            ? service.includeFolder(otherId, "")
                            : service.includeFile(bundleId ?? otherId, file.id);
                    await inclusion.catch(() => undefined);
                }
                return realStat(target);
            });

            await service.changeSavePath(movingId, newDir);
            expect(await pathExists(path.join(newDir, "movie.bin.part"))).toBe(false);
            await expect(inclusion).rejects.toThrow("다른 다운로드와 겹치는 파일");
            expect(repository.getFile(file.id)?.selected).toBe(0);
            await service.includeFile(bundleId ?? otherId, file.id);
            expect(await fse.readFile(part, "utf8")).toBe("B");
        },
    );

    it("moves completed files even when another collection in the same folder has that file unselected", async () => {
        const { service, internals } = await createServiceHarness();
        const sharedDir = path.join(tempDir, "unsel-other-shared");
        const newDir = path.join(tempDir, "unsel-other-new");
        await fse.ensureDir(sharedDir);
        await fse.ensureDir(newDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-other-a", "A", [
                { id: "a1", name: "done.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-other-a",
            savePath: sharedDir,
            selectedPaths: ["done.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colA)[0]!.id);

        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-other-b", "B", [
                { id: "b1", name: "other.bin", size: 10 },
                { id: "b2", name: "done.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-other-b",
            savePath: sharedDir,
            selectedPaths: ["other.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await fse.outputFile(path.join(sharedDir, "done.bin"), "hello");

        await service.changeSavePath(colA, newDir);

        expect(await fse.readFile(path.join(newDir, "done.bin"), "utf8")).toBe("hello");
        expect(await pathExists(path.join(sharedDir, "done.bin"))).toBe(false);
    });

    it("preserves unrelated existing files in oldDir matching an unpublished bundle plain file", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "bundle-plain-old");
        const newDir = path.join(tempDir, "bundle-plain-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "99998888-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const manifest = { renames: {}, selectedPaths: ["plain.txt"], splitFiles: [] };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "plain.txt", size: 11 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:plain",
            name: "PlainBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-plain-0", "PlainBundle (1/1)", [
                { id: "p1", name: "plain.txt", size: 11 },
            ]),
            url: "https://kiosk.ac/c/share-plain-0",
            savePath: childOldSavePath,
            selectedPaths: ["plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(childId)[0]!.id);
        internals.repository.markCollectionStatus(childId, "completed");

        await fse.outputFile(path.join(oldDir, "plain.txt"), "user-existing");
        await fse.outputFile(path.join(childOldSavePath, "plain.txt"), "bundle-file");

        const updated = await service.changeSavePath(bundleId, newDir);

        expect(updated?.status).toBe("completed");
        expect(await fse.readFile(path.join(oldDir, "plain.txt"), "utf8")).toBe("user-existing");
        expect(await fse.readFile(path.join(newDir, "plain.txt"), "utf8")).toBe("bundle-file");
    });

    it("rejects relocating a bundle when the target directory already contains its kdtmp folder", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "bundle-kdtmp-old");
        const newDir = path.join(tempDir, "bundle-kdtmp-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "77776666-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const manifest = { renames: {}, selectedPaths: ["plain.txt"], splitFiles: [] };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "plain.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:kdtmp",
            name: "KdtmpBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-kdtmp-0", "KdtmpBundle (1/1)", [
                { id: "p1", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-kdtmp-0",
            savePath: childOldSavePath,
            selectedPaths: ["plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        await fse.outputFile(path.join(childOldSavePath, "plain.txt.part"), "part");
        await fse.outputFile(path.join(newDir, tempDirName, "keep.txt"), "do-not-delete");

        await expect(service.changeSavePath(bundleId, newDir)).rejects.toThrow(
            "임시 작업 폴더가 이미 존재합니다",
        );
        expect(await fse.readFile(path.join(newDir, tempDirName, "keep.txt"), "utf8")).toBe(
            "do-not-delete",
        );
        expect(await fse.readFile(path.join(childOldSavePath, "plain.txt.part"), "utf8")).toBe(
            "part",
        );
        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(oldDir);
    });

    it("finalizes a bundle at its original path if the last child finishes during suspend and relocation is rejected", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "bundle-rec-old");
        const newDir = path.join(tempDir, "bundle-rec-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "55554444-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const manifest = { renames: {}, selectedPaths: ["plain.txt"], splitFiles: [] };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "plain.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:rec",
            name: "RecBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: false,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-rec-0", "RecBundle (1/1)", [
                { id: "p1", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-rec-0",
            savePath: childOldSavePath,
            selectedPaths: ["plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: false,
        });
        const file = internals.repository.listFiles(childId)[0]!;
        await fse.outputFile(path.join(childOldSavePath, "plain.txt"), "PLAIN");
        await fse.outputFile(path.join(newDir, "plain.txt"), "collision");

        vi.spyOn(internals.scheduler, "suspendCollection").mockImplementation(async () => {
            internals.repository.completeFile(file.id);
            internals.repository.markCollectionStatus(childId, "completed");
        });
        vi.spyOn(internals.scheduler, "resumeSuspendedCollection").mockImplementation(
            () => undefined,
        );

        await expect(service.changeSavePath(bundleId, newDir)).rejects.toThrow("이미 존재합니다");
        expect(internals.repository.getBundle(bundleId)?.status).toBe("completed");
        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(oldDir);
        expect(await fse.readFile(path.join(oldDir, "plain.txt"), "utf8")).toBe("PLAIN");
        expect(await fse.readFile(path.join(newDir, "plain.txt"), "utf8")).toBe("collision");
    });

    it.each(["error", "expired"] as const)(
        "pauses siblings after a successful move when a child enters %s during suspension",
        async (status) => {
            const { service, internals } = await createServiceHarness();
            const { repository, scheduler } = internals;
            const oldDir = path.join(tempDir, "old");
            const newDir = path.join(tempDir, "new");
            await fse.ensureDir(newDir);
            const bundleId = "55554444-1111-2222-3333-444444444444";
            const files = [
                { id: "p1", name: "first.txt", size: 5 },
                { id: "p2", name: "second.txt", size: 6 },
            ];
            repository.insertBundle({
                id: bundleId,
                sourceInput: "kds:suspend",
                name: "Bundle",
                treeJson: JSON.stringify(
                    makeLoadedKioskCollection("bundle", "Bundle", files).collection.tree,
                ),
                manifestJson: JSON.stringify({
                    selectedPaths: files.map((file) => file.name),
                    splitFiles: [],
                    renames: {},
                }),
                savePath: oldDir,
                expires: Math.floor(Date.now() / 1000) + 86_400,
                startPaused: false,
            });
            const [siblingId, failedId] = files.map((file, ordinal) =>
                repository.insertDownload({
                    loaded: makeLoadedKioskCollection(file.id, "Bundle", [file]),
                    url: `https://kiosk.ac/c/${file.id}`,
                    savePath: path.join(oldDir, getBundleTempDirName(bundleId), String(ordinal)),
                    selectedPaths: [file.name],
                    asciiFilenames: false,
                    bundleId,
                    ordinal,
                    startPaused: false,
                }),
            );
            const schedule = vi.spyOn(scheduler, "requestSchedule").mockImplementation(() => {});
            const suspend = scheduler.suspendCollection.bind(scheduler);
            vi.spyOn(scheduler, "suspendCollection").mockImplementationOnce(async (id) => {
                await suspend(id);
                repository.markCollectionStatus(failedId, status, "Child failed");
                await internals.handleCollectionUpdate(failedId);
            });

            await service.changeSavePath(bundleId, newDir);

            expect(repository.getBundle(bundleId)).toMatchObject({
                savePath: newDir,
                status: "error",
                error: "Child failed",
            });
            expect(repository.getCollection(failedId)?.status).toBe(status);
            expect(repository.getCollection(siblingId)?.status).toBe("paused");
            expect(schedule).not.toHaveBeenCalled();
        },
    );

    it("rejects relocating a collection into another bundle's kdtmp directory or subdirectory", async () => {
        const { service, internals } = await createServiceHarness();
        const colOldDir = path.join(tempDir, "col-old");
        const bundleDir = path.join(tempDir, "other-bundle");
        await fse.ensureDir(colOldDir);
        await fse.ensureDir(bundleDir);

        const otherBundleId = "33332222-1111-2222-3333-444444444444";
        const otherTempRoot = path.join(bundleDir, getBundleTempDirName(otherBundleId));
        const otherTempSub = path.join(otherTempRoot, "sub");
        await fse.ensureDir(otherTempSub);

        internals.repository.insertBundle({
            id: otherBundleId,
            sourceInput: "kds:other",
            name: "OtherBundle",
            treeJson: JSON.stringify({ type: "dir", id: "root", name: "", entries: [] }),
            manifestJson: JSON.stringify({ renames: {}, selectedPaths: [], splitFiles: [] }),
            savePath: bundleDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-into-kdtmp", "Done", [
                { id: "f1", name: "precious.bin", size: 8 },
            ]),
            url: "https://kiosk.ac/c/share-into-kdtmp",
            savePath: colOldDir,
            selectedPaths: ["precious.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(colOldDir, "precious.bin"), "precious");

        await expect(service.changeSavePath(colId, otherTempRoot)).rejects.toThrow(
            "다른 다운로드의 임시 작업 폴더 내부로는 저장 경로를 변경할 수 없습니다",
        );
        await expect(service.changeSavePath(colId, otherTempSub)).rejects.toThrow(
            "다른 다운로드의 임시 작업 폴더 내부로는 저장 경로를 변경할 수 없습니다",
        );
        const alias = path.join(tempDir, "alias");
        await fse.symlink(otherTempRoot, alias, process.platform === "win32" ? "junction" : "dir");
        await expect(
            service.changeSavePath(colId, path.join(alias, "new", "child")),
        ).rejects.toThrow("다른 다운로드의 임시 작업 폴더 내부");
        expect(await pathExists(path.join(otherTempRoot, "new"))).toBe(false);
        expect(internals.repository.getCollection(colId)?.savePath).toBe(colOldDir);
        expect(await fse.readFile(path.join(colOldDir, "precious.bin"), "utf8")).toBe("precious");
    });

    it("rejects duplicate changeSavePath requests while target directory validation is still pending", async () => {
        const { kd, service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "dup-old");
        const dir1 = path.join(tempDir, "dup-1");
        const dir2 = path.join(tempDir, "dup-2");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(dir1);
        await fse.ensureDir(dir2);

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-dup", "Dup", [
                { id: "f1", name: "item.bin", size: 4 },
            ]),
            url: "https://kiosk.ac/c/share-dup",
            savePath: oldDir,
            selectedPaths: ["item.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(oldDir, "item.bin"), "data");

        let releaseFirstValidation!: () => void;
        const firstEnteredValidation = new Promise<void>((resolve) => {
            const realWritable = kd.lib.fs.isPathWritable.bind(kd.lib.fs);
            vi.spyOn(kd.lib.fs, "isPathWritable").mockImplementation(async (target) => {
                if (path.resolve(target) === path.resolve(dir1)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseFirstValidation = done;
                    });
                }
                return realWritable(target);
            });
        });

        const firstRequest = service.changeSavePath(colId, dir1);
        await firstEnteredValidation;

        await expect(service.changeSavePath(colId, dir2)).rejects.toThrow(
            "저장 경로를 변경하는 중입니다",
        );

        releaseFirstValidation();
        const updated = await firstRequest;
        expect(updated?.savePath).toBe(path.resolve(dir1));
        expect(internals.repository.getCollection(colId)?.savePath).toBe(path.resolve(dir1));
        expect(await fse.readFile(path.join(dir1, "item.bin"), "utf8")).toBe("data");
        expect(await pathExists(path.join(dir2, "item.bin"))).toBe(false);
    });

    it("cleans up newly created empty kdtmp directories on rollback so retrying the same destination succeeds", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "retry-bundle-old");
        const newDir = path.join(tempDir, "retry-bundle-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "44443333-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const manifest = { renames: {}, selectedPaths: ["plain.txt"], splitFiles: [] };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "plain.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:retry",
            name: "RetryBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-retry-0", "RetryBundle (1/1)", [
                { id: "p1", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-retry-0",
            savePath: childOldSavePath,
            selectedPaths: ["plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        await fse.outputFile(path.join(childOldSavePath, "plain.txt.part"), "PART!");

        vi.spyOn(internals.repository, "updateBundleSavePaths").mockImplementationOnce(() => {
            throw new Error("SQLITE_BUSY");
        });

        await expect(service.changeSavePath(bundleId, newDir)).rejects.toThrow("SQLITE_BUSY");
        expect(await pathExists(path.join(newDir, tempDirName))).toBe(false);
        expect(await fse.readFile(path.join(childOldSavePath, "plain.txt.part"), "utf8")).toBe(
            "PART!",
        );

        const retried = await service.changeSavePath(bundleId, newDir);
        expect(retried?.savePath).toBe(path.resolve(newDir));
        expect(
            await fse.readFile(path.join(newDir, tempDirName, "0", "plain.txt.part"), "utf8"),
        ).toBe("PART!");
    });

    it("restores already-published pack files when resuming a bundle that failed finalization after relocation", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "err-bundle-old");
        const newDir = path.join(tempDir, "err-bundle-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "22221111-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const packData = Buffer.from("PACK!");
        const packSha = createHash("sha256").update(packData).digest("hex");
        const plainData = Buffer.from("PLAIN");

        const manifest = {
            renames: {},
            selectedPaths: ["packed.txt", "plain.txt"],
            splitFiles: [
                {
                    path: "packed.txt",
                    size: packData.length,
                    sha256: packSha,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-0",
                            offset: 0,
                            length: packData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "packed.txt", size: 5 } },
                { kind: "file", node: { type: "file", id: "l2", name: "plain.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:err",
            name: "ErrBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: false,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-err-0", "ErrBundle (1/1)", [
                { id: "pack-0", name: "pack-0.bin", size: 5 },
                { id: "plain-0", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-err-0",
            savePath: childOldSavePath,
            selectedPaths: ["pack-0.bin", "plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: false,
        });
        for (const file of internals.repository.listFiles(childId)) {
            internals.repository.completeFile(file.id);
        }
        internals.repository.markCollectionStatus(childId, "completed");
        internals.repository.markBundleStatus(bundleId, "error", "plain move failed earlier");

        // pack-0 was already extracted to oldDir/packed.txt and its pack file deleted; plain.txt
        // stayed in kdtmp when the previous finalization failed.
        await fse.outputFile(path.join(oldDir, "packed.txt"), packData);
        await fse.outputFile(path.join(childOldSavePath, "plain.txt"), plainData);

        const moved = await service.changeSavePath(bundleId, newDir);
        expect(moved?.savePath).toBe(path.resolve(newDir));
        expect(moved?.status).toBe("error");
        expect(await fse.readFile(path.join(newDir, "packed.txt"))).toEqual(packData);

        await service.resumeCollection(bundleId, { force: true });

        expect(internals.repository.getBundle(bundleId)?.status).toBe("completed");
        expect(await fse.readFile(path.join(newDir, "packed.txt"))).toEqual(packData);
        expect(await fse.readFile(path.join(newDir, "plain.txt"))).toEqual(plainData);
        expect(await pathExists(path.join(newDir, tempDirName))).toBe(false);
    });

    it("verifies multi-piece SHA-256 on coordinator restore and reassembles from pieces when an existing file has wrong content", async () => {
        const { service, internals } = await createServiceHarness();
        const saveDir = path.join(tempDir, "mp-hash-verify");
        await fse.ensureDir(saveDir);

        const bundleId = "88887777-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const piece0Data = Buffer.from("AAAA");
        const piece1Data = Buffer.from("BBBB");
        const expected = Buffer.concat([piece0Data, piece1Data]);
        const expectedSha = createHash("sha256").update(expected).digest("hex");

        const manifest = {
            renames: {},
            selectedPaths: ["video.bin"],
            splitFiles: [
                {
                    path: "video.bin",
                    size: expected.length,
                    sha256: expectedSha,
                    pieces: [
                        { sourceIndex: 0, remoteFileId: "piece-0", offset: 0, length: 4 },
                        { sourceIndex: 0, remoteFileId: "piece-1", offset: 4, length: 4 },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                {
                    kind: "file",
                    node: { type: "file", id: "l1", name: "video.bin", size: expected.length },
                },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:mp-hash",
            name: "MpHashBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: saveDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: false,
        });
        const childSavePath = path.join(saveDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-mp-0", "MpHashBundle (1/1)", [
                { id: "piece-0", name: "piece-0.bin", size: 4 },
                { id: "piece-1", name: "piece-1.bin", size: 4 },
            ]),
            url: "https://kiosk.ac/c/share-mp-0",
            savePath: childSavePath,
            selectedPaths: ["piece-0.bin", "piece-1.bin"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: false,
        });
        for (const file of internals.repository.listFiles(childId)) {
            internals.repository.completeFile(file.id);
        }
        internals.repository.markCollectionStatus(childId, "completed");
        internals.repository.markBundleStatus(bundleId, "error", "interrupted earlier");

        await fse.outputFile(path.join(saveDir, "video.bin"), Buffer.from("XXXXXXXX"));
        await fse.outputFile(path.join(childSavePath, "piece-0.bin"), piece0Data);
        await fse.outputFile(path.join(childSavePath, "piece-1.bin"), piece1Data);

        await service.resumeCollection(bundleId, { force: true });

        expect(internals.repository.getBundle(bundleId)?.status).toBe("completed");
        expect(await fse.readFile(path.join(saveDir, "video.bin"))).toEqual(expected);
        expect(await pathExists(path.join(saveDir, tempDirName))).toBe(false);
    });

    it("rejects relocating a bundle when a standalone download already reserved a file inside its target kdtmp directory", async () => {
        const { service, internals } = await createServiceHarness();
        const colOldDir = path.join(tempDir, "rev-col-old");
        const bundleOldDir = path.join(tempDir, "rev-bundle-old");
        const targetDir = path.join(tempDir, "rev-target");
        await fse.ensureDir(colOldDir);
        await fse.ensureDir(bundleOldDir);
        await fse.ensureDir(targetDir);

        const bundleId = "66665555-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-rev-col", "RevCol", [
                { id: "c1", name: "keep.txt", size: 4, dir: tempDirName },
            ]),
            url: "https://kiosk.ac/c/share-rev-col",
            savePath: colOldDir,
            selectedPaths: [`${tempDirName}/keep.txt`],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(colOldDir, tempDirName, "keep.txt"), "KEEP");

        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:rev",
            name: "RevBundle",
            treeJson: JSON.stringify({
                type: "dir",
                id: "root",
                name: "",
                entries: [
                    { kind: "file", node: { type: "file", id: "l1", name: "other.txt", size: 5 } },
                ],
            }),
            manifestJson: JSON.stringify({
                renames: {},
                selectedPaths: ["other.txt"],
                splitFiles: [],
            }),
            savePath: bundleOldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(bundleOldDir, tempDirName, "0");
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-rev-b0", "RevBundle (1/1)", [
                { id: "b1", name: "other.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-rev-b0",
            savePath: childOldSavePath,
            selectedPaths: ["other.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        await fse.outputFile(path.join(childOldSavePath, "other.txt.part"), "part");

        let releaseColMove!: () => void;
        const colReserved = new Promise<void>((resolve) => {
            const realEnsureDir = fse.ensureDir.bind(fse);
            vi.spyOn(fse, "ensureDir").mockImplementation(async (dir) => {
                await realEnsureDir(dir);
                if (path.resolve(String(dir)) === path.resolve(targetDir)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseColMove = done;
                    });
                }
            });
        });

        const colMove = service.changeSavePath(colId, targetDir);
        await colReserved;

        await expect(service.changeSavePath(bundleId, targetDir)).rejects.toThrow(
            "임시 작업 경로가 다른 다운로드와 겹칩니다",
        );

        releaseColMove();
        await colMove;

        expect(await fse.readFile(path.join(targetDir, tempDirName, "keep.txt"), "utf8")).toBe(
            "KEEP",
        );
        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(bundleOldDir);
    });

    it("rejects relocating into a '..'-prefixed subfolder inside another bundle's kdtmp directory", async () => {
        const { service, internals } = await createServiceHarness();
        const colOldDir = path.join(tempDir, "dotdot-col-old");
        const bundleDir = path.join(tempDir, "dotdot-bundle");
        await fse.ensureDir(colOldDir);
        await fse.ensureDir(bundleDir);

        const otherBundleId = "11110000-1111-2222-3333-444444444444";
        const dotDotTarget = path.join(bundleDir, getBundleTempDirName(otherBundleId), "..photos");
        await fse.ensureDir(dotDotTarget);

        internals.repository.insertBundle({
            id: otherBundleId,
            sourceInput: "kds:dotdot",
            name: "DotDotBundle",
            treeJson: JSON.stringify({ type: "dir", id: "root", name: "", entries: [] }),
            manifestJson: JSON.stringify({ renames: {}, selectedPaths: [], splitFiles: [] }),
            savePath: bundleDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });

        const colId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-dotdot", "DotDot", [
                { id: "f1", name: "photo.jpg", size: 4 },
            ]),
            url: "https://kiosk.ac/c/share-dotdot",
            savePath: colOldDir,
            selectedPaths: ["photo.jpg"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colId)[0]!.id);
        await fse.outputFile(path.join(colOldDir, "photo.jpg"), "JPEG");

        await expect(service.changeSavePath(colId, dotDotTarget)).rejects.toThrow(
            "다른 다운로드의 임시 작업 폴더 내부로는 저장 경로를 변경할 수 없습니다",
        );
        expect(internals.repository.getCollection(colId)?.savePath).toBe(colOldDir);
        expect(await fse.readFile(path.join(colOldDir, "photo.jpg"), "utf8")).toBe("JPEG");
    });

    it("does not drop bundle completion when the last child finishes during target directory validation that later fails", async () => {
        const { kd, service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "val-fail-old");
        const readOnlyDir = path.join(tempDir, "val-fail-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(readOnlyDir);

        const bundleId = "aaaa9999-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const manifest = { renames: {}, selectedPaths: ["plain.txt"], splitFiles: [] };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "plain.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:valfail",
            name: "ValFailBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: false,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-valfail-0", "ValFailBundle (1/1)", [
                { id: "p1", name: "plain.txt", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-valfail-0",
            savePath: childOldSavePath,
            selectedPaths: ["plain.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: false,
        });
        const file = internals.repository.listFiles(childId)[0]!;
        await fse.outputFile(path.join(childOldSavePath, "plain.txt"), "PLAIN");

        vi.spyOn(kd.lib.fs, "isPathWritable").mockImplementationOnce(async () => {
            internals.repository.completeFile(file.id);
            internals.repository.markCollectionStatus(childId, "completed");
            await internals.handleCollectionUpdate(childId);
            return false;
        });

        await expect(service.changeSavePath(bundleId, readOnlyDir)).rejects.toThrow(
            "쓰기 권한이 없습니다",
        );

        expect(internals.repository.getBundle(bundleId)?.status).toBe("completed");
        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(oldDir);
        expect(await fse.readFile(path.join(oldDir, "plain.txt"), "utf8")).toBe("PLAIN");
    });

    it("does not mark an undownloaded hashless pack as published during restore when a same-size file exists", async () => {
        const { service, internals } = await createServiceHarness();
        const saveDir = path.join(tempDir, "undownloaded-pack");
        await fse.ensureDir(saveDir);

        const bundleId = "bbbb1111-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const packAData = Buffer.from("DONE!");
        const packBData = Buffer.from("PACK!");

        const manifest = {
            renames: {},
            selectedPaths: ["a.txt", "b.txt"],
            splitFiles: [
                {
                    path: "a.txt",
                    size: packAData.length,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-a",
                            offset: 0,
                            length: packAData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
                {
                    path: "b.txt",
                    size: packBData.length,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "pack-b",
                            offset: 0,
                            length: packBData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                { kind: "file", node: { type: "file", id: "l1", name: "a.txt", size: 5 } },
                { kind: "file", node: { type: "file", id: "l2", name: "b.txt", size: 5 } },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:undownloaded-pack",
            name: "UndownloadedPackBundle",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: saveDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childSavePath = path.join(saveDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-up-0", "UndownloadedPackBundle (1/1)", [
                { id: "pack-a", name: "pack-a.bin", size: 5 },
                { id: "pack-b", name: "pack-b.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-up-0",
            savePath: childSavePath,
            selectedPaths: ["pack-a.bin", "pack-b.bin"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        const childFiles = internals.repository.listFiles(childId);
        // Only pack-a completed and was extracted; pack-b has not been downloaded yet.
        internals.repository.completeFile(childFiles.find((f) => f.remoteId === "pack-a")!.id);
        await fse.outputFile(path.join(saveDir, "a.txt"), packAData);
        // Pre-existing same-size file at b.txt must not prevent extracting pack-b later.
        await fse.outputFile(path.join(saveDir, "b.txt"), Buffer.from("FAKE!"));

        const restoreReassemblyCoordinator = (
            service as unknown as { restoreReassemblyCoordinator: (id: string) => void }
        ).restoreReassemblyCoordinator.bind(service);
        restoreReassemblyCoordinator(bundleId);

        const coordinator = internals.reassemblyCoordinators.get(bundleId)!;
        await coordinator.whenIdle();
        expect(coordinator.isPieceManaged(childId, "pack-b")).toBe(true);

        await fse.outputFile(path.join(childSavePath, "pack-b.bin"), packBData);
        await coordinator.onPieceFileSettled(childId, "pack-b");

        expect(await fse.readFile(path.join(saveDir, "b.txt"))).toEqual(packBData);
        expect(await pathExists(path.join(childSavePath, "pack-b.bin"))).toBe(false);
        expect(coordinator.isComplete()).toBe(true);
    });

    it("rejects creating a direct download inside an exclusively reserved kdtmp folder without looping", async () => {
        const { service, internals } = await createServiceHarness();
        const bundleOldDir = path.join(tempDir, "direct-loop-old");
        const targetDir = path.join(tempDir, "direct-loop-target");
        await fse.ensureDir(bundleOldDir);
        await fse.ensureDir(targetDir);

        const bundleId = "cccc2222-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const reservedTempRoot = path.join(targetDir, tempDirName);

        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:direct-loop",
            name: "DirectLoopBundle",
            treeJson: JSON.stringify({
                type: "dir",
                id: "root",
                name: "",
                entries: [
                    { kind: "file", node: { type: "file", id: "l1", name: "a.txt", size: 4 } },
                ],
            }),
            manifestJson: JSON.stringify({ renames: {}, selectedPaths: ["a.txt"], splitFiles: [] }),
            savePath: bundleOldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(bundleOldDir, tempDirName, "0");
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-dl-0", "DirectLoopBundle (1/1)", [
                { id: "p1", name: "a.txt", size: 4 },
            ]),
            url: "https://kiosk.ac/c/share-dl-0",
            savePath: childOldSavePath,
            selectedPaths: ["a.txt"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        await fse.outputFile(path.join(childOldSavePath, "a.txt.part"), "part");

        let releaseBundleMove!: () => void;
        const bundleReserved = new Promise<void>((resolve) => {
            const realEnsureDir = fse.ensureDir.bind(fse);
            vi.spyOn(fse, "ensureDir").mockImplementation(async (dir) => {
                await realEnsureDir(dir);
                if (path.resolve(String(dir)) === path.resolve(targetDir)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseBundleMove = done;
                    });
                }
            });
        });

        const movePromise = service.changeSavePath(bundleId, targetDir);
        await bundleReserved;

        const loadedDirect: LoadedDirectCollection = {
            provider: "direct",
            rootId: "direct-root",
            passwordProtected: false,
            fileMeta: { rangeSupported: true, finalUrl: "https://example.com/file.bin" },
            collection: {
                shareId: "direct-reserved",
                name: "file.bin",
                expires: Math.floor(Date.now() / 1000) + 86_400,
                segmentSize: 1024,
                passwordProtected: false,
                provider: "direct",
                tree: {
                    type: "dir",
                    id: "direct-root",
                    name: "",
                    entries: [
                        {
                            kind: "file",
                            node: { type: "file", id: "d1", name: "file.bin", size: 10 },
                        },
                    ],
                },
            },
        };
        const claimDirectTarget = (
            service as unknown as {
                claimDirectTarget: (
                    loaded: LoadedDirectCollection,
                    savePath: string,
                    asciiFilenames: boolean,
                    selectedPaths: string[],
                ) => Promise<unknown>;
            }
        ).claimDirectTarget.bind(service);

        await expect(
            claimDirectTarget(loadedDirect, reservedTempRoot, false, ["file.bin"]),
        ).rejects.toThrow("임시 작업 폴더 내부에는 저장할 수 없습니다");

        releaseBundleMove();
        await movePromise;
    });

    it("rejects moving a file whose path collides with a required parent directory of another unfinished download", async () => {
        const { service, internals } = await createServiceHarness();
        const dirA = path.join(tempDir, "dir-conflict-a");
        const dirB = path.join(tempDir, "dir-conflict-b");
        await fse.ensureDir(dirA);
        await fse.ensureDir(dirB);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-flat", "Flat", [
                { id: "f1", name: "done.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-flat",
            savePath: dirA,
            selectedPaths: ["done.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colA)[0]!.id);
        await fse.outputFile(path.join(dirA, "done.bin"), "hello");

        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-nested", "Nested", [
                { id: "f2", name: "child.bin", size: 10, dir: "done.bin" },
            ]),
            url: "https://kiosk.ac/c/share-nested",
            savePath: dirB,
            selectedPaths: ["done.bin/child.bin"],
            asciiFilenames: false,
            startPaused: true,
        });

        await expect(service.changeSavePath(colA, dirB)).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );
        expect(internals.repository.getCollection(colA)?.savePath).toBe(dirA);
        expect(await fse.readFile(path.join(dirA, "done.bin"), "utf8")).toBe("hello");
        expect(await pathExists(path.join(dirB, "done.bin"))).toBe(false);
    });

    it("rejects changing save path when a completed source file is shared with another unfinished download", async () => {
        const { service, internals } = await createServiceHarness();
        const sharedDir = path.join(tempDir, "shared-completed-src");
        const newDir = path.join(tempDir, "shared-completed-dest");
        await fse.ensureDir(sharedDir);
        await fse.ensureDir(newDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-shared-a", "A", [
                { id: "a1", name: "done.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-shared-a",
            savePath: sharedDir,
            selectedPaths: ["done.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        internals.repository.completeFile(internals.repository.listFiles(colA)[0]!.id);

        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-shared-b", "B", [
                { id: "b1", name: "done.bin", size: 5 },
            ]),
            url: "https://kiosk.ac/c/share-shared-b",
            savePath: sharedDir,
            selectedPaths: ["done.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await fse.outputFile(path.join(sharedDir, "done.bin"), "hello");

        await expect(service.changeSavePath(colA, newDir)).rejects.toThrow(
            "다른 다운로드가 사용 중인 파일은 이동할 수 없습니다",
        );
        expect(internals.repository.getCollection(colA)?.savePath).toBe(sharedDir);
        expect(await fse.readFile(path.join(sharedDir, "done.bin"), "utf8")).toBe("hello");
        expect(await pathExists(path.join(newDir, "done.bin"))).toBe(false);
    });

    it("rejects immediately when an exclusive reservation appears mid-check during claimDirectTarget", async () => {
        const { service } = await createServiceHarness();
        const rootDir = path.join(tempDir, "direct-midcheck");
        const tempRoot = path.join(rootDir, "kdtmp-deadbeef");
        await fse.ensureDir(tempRoot);
        await fse.outputFile(path.join(tempRoot, "file.bin"), "existing");

        const loadedDirect: LoadedDirectCollection = {
            provider: "direct",
            rootId: "direct-root",
            passwordProtected: false,
            fileMeta: { rangeSupported: true, finalUrl: "https://example.com/file.bin" },
            collection: {
                shareId: "direct-mid",
                name: "file.bin",
                expires: Math.floor(Date.now() / 1000) + 86_400,
                segmentSize: 1024,
                passwordProtected: false,
                provider: "direct",
                tree: {
                    type: "dir",
                    id: "direct-root",
                    name: "",
                    entries: [
                        {
                            kind: "file",
                            node: { type: "file", id: "d1", name: "file.bin", size: 10 },
                        },
                    ],
                },
            },
        };
        const relocationPaths = (
            service as unknown as {
                relocationPaths: {
                    reserve: (
                        ownerId: string,
                        input: { savePaths: string[]; exclusiveDirs: string[] },
                        otherPersisted: ReturnType<
                            typeof import("./relocate").createNormalizedPathClaim
                        >,
                        destBasePath: string,
                    ) => void;
                    release: (ownerId: string) => void;
                };
            }
        ).relocationPaths;
        const { createNormalizedPathClaim } = await import("./relocate");

        const statSpy = vi.spyOn(fse, "stat");
        const realRelease = relocationPaths.release.bind(relocationPaths);
        let reserved = false;
        vi.spyOn(relocationPaths, "release").mockImplementation((ownerId) => {
            realRelease(ownerId);
            if (!reserved && ownerId.startsWith("create-direct:")) {
                reserved = true;
                relocationPaths.reserve(
                    "other-bundle",
                    { savePaths: [rootDir], exclusiveDirs: [tempRoot] },
                    createNormalizedPathClaim(),
                    rootDir,
                );
            }
        });

        const claimDirectTarget = (
            service as unknown as {
                claimDirectTarget: (
                    loaded: LoadedDirectCollection,
                    savePath: string,
                    asciiFilenames: boolean,
                    selectedPaths: string[],
                ) => Promise<unknown>;
            }
        ).claimDirectTarget.bind(service);

        await expect(
            claimDirectTarget(loadedDirect, tempRoot, false, ["file.bin"]),
        ).rejects.toThrow("임시 작업 폴더 내부에는 저장할 수 없습니다");
        expect(statSpy.mock.calls.length).toBeLessThan(10);
    });

    it("rejects relocating a bundle instead of separating a protected reassembly .part file from its progress.json", async () => {
        const { service, internals } = await createServiceHarness();
        const oldDir = path.join(tempDir, "reasm-split-old");
        const newDir = path.join(tempDir, "reasm-split-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const bundleId = "dddd3333-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const piece0Data = Buffer.from("AAAA");
        const piece1Data = Buffer.from("BBBB");
        const expectedSha = createHash("sha256")
            .update(Buffer.concat([piece0Data, piece1Data]))
            .digest("hex");

        const manifest = {
            renames: {},
            selectedPaths: ["big.bin"],
            splitFiles: [
                {
                    path: "big.bin",
                    size: piece0Data.length + piece1Data.length,
                    sha256: expectedSha,
                    pieces: [
                        { sourceIndex: 0, remoteFileId: "piece-0", offset: 0, length: 4 },
                        { sourceIndex: 0, remoteFileId: "piece-1", offset: 4, length: 4 },
                    ],
                },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:reasm-split",
            name: "ReasmSplitBundle",
            treeJson: JSON.stringify({
                type: "dir",
                id: "root",
                name: "",
                entries: [
                    { kind: "file", node: { type: "file", id: "l1", name: "big.bin", size: 8 } },
                ],
            }),
            manifestJson: JSON.stringify(manifest),
            savePath: oldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(oldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-rs-0", "ReasmSplitBundle (1/1)", [
                { id: "piece-0", name: "piece-0.bin", size: 4 },
                { id: "piece-1", name: "piece-1.bin", size: 4 },
            ]),
            url: "https://kiosk.ac/c/share-rs-0",
            savePath: childOldSavePath,
            selectedPaths: ["piece-0.bin", "piece-1.bin"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        const childFiles = internals.repository.listFiles(childId);
        internals.repository.completeFile(childFiles.find((f) => f.remoteId === "piece-0")!.id);

        // Another unfinished collection in oldDir also targets big.bin, protecting big.bin.part.
        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-rs-other", "Other", [
                { id: "o1", name: "big.bin", size: 8 },
            ]),
            url: "https://kiosk.ac/c/share-rs-other",
            savePath: oldDir,
            selectedPaths: ["big.bin"],
            asciiFilenames: false,
            startPaused: true,
        });

        await fse.outputFile(path.join(oldDir, "big.bin.part"), piece0Data);
        await fse.outputFile(
            path.join(oldDir, "big.bin.part.progress.json"),
            JSON.stringify({ nextIndex: 1, assembledBytes: 4 }),
        );

        await expect(service.changeSavePath(bundleId, newDir)).rejects.toThrow(
            "다른 다운로드가 사용 중인 파일은 이동할 수 없습니다",
        );

        expect(internals.repository.getBundle(bundleId)?.savePath).toBe(oldDir);
        expect(internals.repository.getBundle(bundleId)?.status).not.toBe("error");
        expect(await fse.readFile(path.join(oldDir, "big.bin.part"))).toEqual(piece0Data);
        expect(await pathExists(path.join(oldDir, "big.bin.part.progress.json"))).toBe(true);
        expect(await pathExists(path.join(newDir, "big.bin.part"))).toBe(false);
        expect(await pathExists(path.join(newDir, "big.bin.part.progress.json"))).toBe(false);
    });

    it("prevents duplicate target assignment when changeSavePath races with direct download creation", async () => {
        const { service, internals, settingGet } = await createServiceHarness();
        settingGet.mockImplementation(async (key: unknown) =>
            key === "transfer.startTransfersPaused" ? true : false,
        );
        const oldDir = path.join(tempDir, "race-direct-old");
        const oldDir2 = path.join(tempDir, "race-direct-old-2");
        const newDir = path.join(tempDir, "race-direct-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(oldDir2);
        await fse.ensureDir(newDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-race-a", "A", [
                { id: "a1", name: "file.bin", size: 10 },
            ]),
            url: "https://kiosk.ac/c/share-race-a",
            savePath: oldDir,
            selectedPaths: ["file.bin"],
            asciiFilenames: false,
            startPaused: true,
        });

        const makeDirectLoaded = (shareId: string): LoadedDirectCollection => ({
            provider: "direct",
            rootId: `root-${shareId}`,
            passwordProtected: false,
            fileMeta: { rangeSupported: true, finalUrl: `https://example.com/${shareId}.bin` },
            collection: {
                shareId,
                name: "file.bin",
                expires: Math.floor(Date.now() / 1000) + 86_400,
                segmentSize: 1024,
                passwordProtected: false,
                provider: "direct",
                tree: {
                    type: "dir",
                    id: `root-${shareId}`,
                    name: "",
                    entries: [
                        {
                            kind: "file",
                            node: { type: "file", id: "d1", name: "file.bin", size: 10 },
                        },
                    ],
                },
            },
        });

        const preparedDrafts = (
            service as unknown as {
                preparedDrafts: Map<
                    string,
                    {
                        id: string;
                        sourceInput: string;
                        asciiFilenames: boolean;
                        correlationId: string;
                        scope: "app";
                        loaded: LoadedDirectCollection;
                    }
                >;
            }
        ).preparedDrafts;

        preparedDrafts.set("draft-1", {
            id: "draft-1",
            sourceInput: "https://example.com/direct-1.bin",
            asciiFilenames: false,
            correlationId: "corr-1",
            scope: "app",
            loaded: makeDirectLoaded("direct-race-1"),
        });

        const moveAResults: Array<Promise<unknown>> = [];
        const realStat = fse.stat.bind(fse);
        const statSpy = vi.spyOn(fse, "stat").mockImplementation(async (target) => {
            if (
                moveAResults.length === 0 &&
                path.resolve(String(target)) === path.join(newDir, "file.bin")
            ) {
                moveAResults.push(
                    service.changeSavePath(colA, newDir).catch((error: unknown) => error),
                );
            }
            return realStat(target);
        });

        const createdB = await service.create({
            draftId: "draft-1",
            savePath: newDir,
            selectedPaths: ["file.bin"],
        });

        expect(moveAResults).toHaveLength(1);
        const moveAOutcome = await moveAResults[0];
        expect(moveAOutcome).toBeInstanceOf(Error);
        expect((moveAOutcome as Error).message).toContain("다른 다운로드와 겹치는 파일");
        expect(createdB.savePath).toBe(path.resolve(newDir));
        expect(internals.repository.getCollection(colA)?.savePath).toBe(oldDir);

        // Also verify multi-attempt DB refresh: if another collection completes a relocation onto
        // `file (1).bin` while attempt 0 checks an existing `file.bin` on disk, direct creation
        // sees the newly committed DB target and picks `file (2).bin`.
        statSpy.mockRestore();
        const newDir2 = path.join(tempDir, "race-direct-new-2");
        await fse.ensureDir(newDir2);
        await fse.outputFile(path.join(newDir2, "file.bin"), "disk-existing");
        const colA2 = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-race-a2", "A2", [
                { id: "a2", name: "file (1).bin", size: 10 },
            ]),
            url: "https://kiosk.ac/c/share-race-a2",
            savePath: oldDir2,
            selectedPaths: ["file (1).bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        preparedDrafts.set("draft-2", {
            id: "draft-2",
            sourceInput: "https://example.com/direct-2.bin",
            asciiFilenames: false,
            correlationId: "corr-2",
            scope: "app",
            loaded: makeDirectLoaded("direct-race-2"),
        });

        let movedA2 = false;
        vi.spyOn(fse, "stat").mockImplementation(async (target) => {
            if (!movedA2 && path.resolve(String(target)) === path.join(newDir2, "file.bin")) {
                movedA2 = true;
                await service.changeSavePath(colA2, newDir2);
            }
            return realStat(target);
        });

        const createdB2 = await service.create({
            draftId: "draft-2",
            savePath: newDir2,
            selectedPaths: ["file.bin"],
        });

        expect(internals.repository.getCollection(colA2)?.savePath).toBe(path.resolve(newDir2));
        expect(internals.repository.getCollection(createdB2.id)?.name).toBe("file (2).bin");
        expect(internals.repository.listFiles(createdB2.id)[0]?.path).toBe("file (2).bin");
    });

    it("avoids overwriting direct files with extended bundle final targets relocated mid-claim", async () => {
        const { service, internals, settingGet } = await createServiceHarness();
        settingGet.mockImplementation(async (key: unknown) =>
            key === "transfer.startTransfersPaused" ? true : false,
        );
        const bundleOldDir = path.join(tempDir, "bundle-direct-old");
        const targetDir = path.join(tempDir, "bundle-direct-target");
        await fse.ensureDir(bundleOldDir);
        await fse.ensureDir(targetDir);
        await fse.outputFile(path.join(targetDir, "file.bin"), "EXISTING");

        const bundleId = "cccc1111-1111-2222-3333-444444444444";
        const tempDirName = getBundleTempDirName(bundleId);
        const plainData = Buffer.from("BUNDLE-PLAIN");
        const splitData = Buffer.from("BUNDLE-SPLIT");
        const manifest = {
            renames: {},
            selectedPaths: ["file (1).bin", "file (2).bin"],
            splitFiles: [
                {
                    path: "file (2).bin",
                    size: splitData.length,
                    pieces: [
                        {
                            sourceIndex: 0,
                            remoteFileId: "p-split",
                            offset: 0,
                            length: splitData.length,
                            remoteOffset: 0,
                        },
                    ],
                },
            ],
        };
        const logicalTree: DirNode = {
            type: "dir",
            id: "root",
            name: "",
            entries: [
                {
                    kind: "file",
                    node: {
                        type: "file",
                        id: "l1",
                        name: "file (1).bin",
                        size: plainData.length,
                    },
                },
                {
                    kind: "file",
                    node: {
                        type: "file",
                        id: "l2",
                        name: "file (2).bin",
                        size: splitData.length,
                    },
                },
            ],
        };
        internals.repository.insertBundle({
            id: bundleId,
            sourceInput: "kds:bundle-direct",
            name: "BundleDirect",
            treeJson: JSON.stringify(logicalTree),
            manifestJson: JSON.stringify(manifest),
            savePath: bundleOldDir,
            expires: Math.floor(Date.now() / 1000) + 86_400,
            startPaused: true,
        });
        const childOldSavePath = path.join(bundleOldDir, tempDirName, "0");
        const childId = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-bd-0", "BundleDirect (1/1)", [
                { id: "p-plain", name: "file (1).bin", size: plainData.length },
                { id: "p-split", name: "pack-split.bin", size: splitData.length },
            ]),
            url: "https://kiosk.ac/c/share-bd-0",
            savePath: childOldSavePath,
            selectedPaths: ["file (1).bin", "pack-split.bin"],
            asciiFilenames: false,
            bundleId,
            ordinal: 0,
            startPaused: true,
        });
        for (const file of internals.repository.listFiles(childId)) {
            internals.repository.completeFile(file.id);
        }
        await fse.outputFile(path.join(childOldSavePath, "file (1).bin"), plainData);
        await fse.outputFile(path.join(childOldSavePath, "pack-split.bin"), splitData);

        const preparedDrafts = (
            service as unknown as {
                preparedDrafts: Map<
                    string,
                    {
                        id: string;
                        sourceInput: string;
                        asciiFilenames: boolean;
                        correlationId: string;
                        scope: "app";
                        loaded: LoadedDirectCollection;
                    }
                >;
            }
        ).preparedDrafts;
        preparedDrafts.set("draft-bundle-race", {
            id: "draft-bundle-race",
            sourceInput: "https://example.com/file.bin",
            asciiFilenames: false,
            correlationId: "corr-bundle-race",
            scope: "app",
            loaded: {
                provider: "direct",
                rootId: "root-bd",
                passwordProtected: false,
                fileMeta: { rangeSupported: true, finalUrl: "https://example.com/file.bin" },
                collection: {
                    shareId: "direct-bd",
                    name: "file.bin",
                    expires: Math.floor(Date.now() / 1000) + 86_400,
                    segmentSize: 1024,
                    passwordProtected: false,
                    provider: "direct",
                    tree: {
                        type: "dir",
                        id: "root-bd",
                        name: "",
                        entries: [
                            {
                                kind: "file",
                                node: { type: "file", id: "d1", name: "file.bin", size: 6 },
                            },
                        ],
                    },
                },
            },
        });

        let relocatedBundle = false;
        const realStat = fse.stat.bind(fse);
        vi.spyOn(fse, "stat").mockImplementation(async (target) => {
            if (
                !relocatedBundle &&
                path.resolve(String(target)) === path.join(targetDir, "file.bin")
            ) {
                relocatedBundle = true;
                await service.changeSavePath(bundleId, targetDir);
            }
            return realStat(target);
        });

        const createdDirect = await service.create({
            draftId: "draft-bundle-race",
            savePath: targetDir,
            selectedPaths: ["file.bin"],
        });

        expect(internals.repository.getCollection(createdDirect.id)?.name).toBe("file (3).bin");
        await fse.outputFile(path.join(targetDir, "file (3).bin"), "DIRECT");

        internals.repository.markCollectionStatus(childId, "completed");
        await (
            service as unknown as {
                finalizeDownloadBundle: (id: string) => Promise<void>;
            }
        ).finalizeDownloadBundle(bundleId);

        expect(internals.repository.getBundle(bundleId)?.status).toBe("completed");
        expect(await fse.readFile(path.join(targetDir, "file (1).bin"), "utf8")).toBe(
            "BUNDLE-PLAIN",
        );
        expect(await fse.readFile(path.join(targetDir, "file (2).bin"), "utf8")).toBe(
            "BUNDLE-SPLIT",
        );
        expect(await fse.readFile(path.join(targetDir, "file (3).bin"), "utf8")).toBe("DIRECT");
    });

    it.each(["folder", "alias"])(
        "keeps inaccessible %s history out of unrelated moves but blocks aliases into it",
        async (kind) => {
            const { service, internals } = await createServiceHarness();
            const history = path.join(tempDir, "history");
            const alias = path.join(tempDir, "alias");
            const oldDir = path.join(tempDir, "old");
            const newDir = path.join(tempDir, "new");
            await fse.ensureDir(history);
            await fse.symlink(history, alias, process.platform === "win32" ? "junction" : "dir");
            const insert = (name: string, savePath: string) =>
                internals.repository.insertDownload({
                    loaded: makeLoadedKioskCollection(name, name, [{ id: name, name, size: 4 }]),
                    url: `https://kiosk.ac/c/${name}`,
                    savePath,
                    selectedPaths: [name],
                    asciiFilenames: false,
                    startPaused: true,
                });
            const inaccessible = kind === "alias" ? alias : history;
            const candidate = kind === "alias" ? history : alias;
            const past = insert("past.bin", inaccessible);
            internals.repository.completeFile(internals.repository.listFiles(past)[0]!.id);
            const moving = insert("moving.bin", oldDir);
            await fse.outputFile(path.join(oldDir, "moving.bin.part"), "data");
            const realpath = originalFs.realpathSync.native;
            vi.spyOn(originalFs.realpathSync, "native").mockImplementation((dir) => {
                if (dir === inaccessible)
                    throw Object.assign(new Error("Access denied"), { code: "EACCES" });
                return realpath(dir);
            });

            await service.changeSavePath(moving, newDir);
            await expect(
                service.changeSavePath(moving, path.join(candidate, "new")),
            ).rejects.toThrow("경로가 겹치는지 확인할 수 없습니다");
            expect(internals.repository.getCollection(moving)?.savePath).toBe(newDir);
            expect(await fse.readFile(path.join(newDir, "moving.bin.part"), "utf8")).toBe("data");
        },
    );

    it("does not re-query DB ownership on disk collisions when no DB ownership change occurred", async () => {
        const { service, internals, settingGet } = await createServiceHarness();
        settingGet.mockImplementation(async (key: unknown) =>
            key === "transfer.startTransfersPaused" ? true : false,
        );
        const otherDir = path.join(tempDir, "direct-query-other");
        const targetDir = path.join(tempDir, "direct-query-target");
        await fse.ensureDir(otherDir);
        await fse.ensureDir(targetDir);

        internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection(
                "share-many",
                "Many",
                Array.from({ length: 50 }, (_, index) => ({
                    id: `m-${index}`,
                    name: `item-${index}.bin`,
                    size: 10,
                })),
            ),
            url: "https://kiosk.ac/c/share-many",
            savePath: otherDir,
            selectedPaths: Array.from({ length: 50 }, (_, index) => `item-${index}.bin`),
            asciiFilenames: false,
            startPaused: true,
        });

        await fse.outputFile(path.join(targetDir, "file.bin"), "0");
        for (let index = 1; index < 20; index += 1) {
            await fse.outputFile(path.join(targetDir, `file (${index}).bin`), String(index));
        }

        const preparedDrafts = (
            service as unknown as {
                preparedDrafts: Map<
                    string,
                    {
                        id: string;
                        sourceInput: string;
                        asciiFilenames: boolean;
                        correlationId: string;
                        scope: "app";
                        loaded: LoadedDirectCollection;
                    }
                >;
            }
        ).preparedDrafts;
        preparedDrafts.set("draft-many-disk", {
            id: "draft-many-disk",
            sourceInput: "https://example.com/file.bin",
            asciiFilenames: false,
            correlationId: "corr-many-disk",
            scope: "app",
            loaded: {
                provider: "direct",
                rootId: "root-md",
                passwordProtected: false,
                fileMeta: { rangeSupported: true, finalUrl: "https://example.com/file.bin" },
                collection: {
                    shareId: "direct-md",
                    name: "file.bin",
                    expires: Math.floor(Date.now() / 1000) + 86_400,
                    segmentSize: 1024,
                    passwordProtected: false,
                    provider: "direct",
                    tree: {
                        type: "dir",
                        id: "root-md",
                        name: "",
                        entries: [
                            {
                                kind: "file",
                                node: { type: "file", id: "d1", name: "file.bin", size: 6 },
                            },
                        ],
                    },
                },
            },
        });

        const listTargetsSpy = vi.spyOn(internals.repository, "listUnfinishedFileTargets");
        const listBundlesSpy = vi.spyOn(internals.repository, "listBundles");
        const listSavePathsSpy = vi.spyOn(
            internals.repository,
            "listStandaloneCollectionSavePaths",
        );
        const realpath = originalFs.realpathSync.native;
        vi.spyOn(originalFs.realpathSync, "native").mockImplementation((dir) => {
            if (dir === otherDir) throw Object.assign(new Error("Offline"), { code: "EIO" });
            return realpath(dir);
        });

        const created = await service.create({
            draftId: "draft-many-disk",
            savePath: targetDir,
            selectedPaths: ["file.bin"],
        });

        expect(internals.repository.getCollection(created.id)?.name).toBe("file (20).bin");
        expect(listTargetsSpy).toHaveBeenCalledTimes(1);
        expect(listBundlesSpy).toHaveBeenCalledTimes(1);
        expect(listSavePathsSpy).toHaveBeenCalledTimes(1);
    });

    it("rejects non-direct create, extended create, import, and include calls that collide with an active relocation reservation", async () => {
        const { service, internals, settingGet } = await createServiceHarness();
        settingGet.mockImplementation(async (key: unknown) =>
            key === "transfer.startTransfersPaused" ? true : false,
        );
        const oldDir = path.join(tempDir, "active-res-old");
        const newDir = path.join(tempDir, "active-res-new");
        await fse.ensureDir(oldDir);
        await fse.ensureDir(newDir);

        const colA = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-res-a", "A", [
                { id: "a1", name: "file.bin", size: 10 },
            ]),
            url: "https://kiosk.ac/c/share-res-a",
            savePath: oldDir,
            selectedPaths: ["file.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        await fse.outputFile(path.join(oldDir, "file.bin.part"), "PART");

        const colExisting = internals.repository.insertDownload({
            loaded: makeLoadedKioskCollection("share-res-existing", "Existing", [
                { id: "e1", name: "keep.bin", size: 4 },
                { id: "e2", name: "file.bin", size: 10 },
            ]),
            url: "https://kiosk.ac/c/share-res-existing",
            savePath: newDir,
            selectedPaths: ["keep.bin"],
            asciiFilenames: false,
            startPaused: true,
        });
        const unselectedFile = internals.repository
            .listFiles(colExisting)
            .find((file) => file.path === "file.bin")!;
        expect(unselectedFile.selected).toBe(0);

        const kdxPath = path.join(tempDir, "import.kdx");
        await fse.writeFile(
            kdxPath,
            encodeDownloadTransfer(internals.repository.buildTransferPayload(colA)),
        );

        const preparedDrafts = (
            service as unknown as {
                preparedDrafts: Map<string, Record<string, unknown>>;
            }
        ).preparedDrafts;
        preparedDrafts.set("draft-kiosk-collide", {
            id: "draft-kiosk-collide",
            sourceInput: "https://kio.ac/c/share-kiosk-collide",
            asciiFilenames: false,
            correlationId: "corr-kiosk-collide",
            scope: "app",
            loaded: makeLoadedKioskCollection("share-kiosk-collide", "Collide", [
                { id: "k1", name: "file.bin", size: 10 },
            ]),
        });
        preparedDrafts.set("draft-kiosk-other", {
            id: "draft-kiosk-other",
            sourceInput: "https://kio.ac/c/share-kiosk-other",
            asciiFilenames: false,
            correlationId: "corr-kiosk-other",
            scope: "app",
            loaded: makeLoadedKioskCollection("share-kiosk-other", "Other", [
                { id: "k2", name: "other.bin", size: 10 },
            ]),
        });
        const extSource = makeLoadedKioskCollection("share-ext-src", "Ext (1/1)", [
            { id: "x1", name: "file.bin", size: 10 },
        ]);
        preparedDrafts.set("draft-ext-collide", {
            id: "draft-ext-collide",
            sourceInput: "kds:ext-collide",
            asciiFilenames: false,
            correlationId: "corr-ext-collide",
            scope: "app",
            loaded: {
                manifest: { collectionIds: [], splitFiles: [] },
                sources: [extSource],
                collection: {
                    shareId: "ext-collide",
                    name: "Ext",
                    expires: extSource.collection.expires,
                    segmentSize: extSource.collection.segmentSize,
                    passwordProtected: false,
                    provider: "extended",
                    tree: extSource.collection.tree,
                },
            },
        });

        let releaseRelocation!: () => void;
        const relocationReserved = new Promise<void>((resolve) => {
            const realEnsureDir = fse.ensureDir.bind(fse);
            vi.spyOn(fse, "ensureDir").mockImplementation(async (dir) => {
                await realEnsureDir(dir);
                if (path.resolve(String(dir)) === path.resolve(newDir)) {
                    resolve();
                    await new Promise<void>((done) => {
                        releaseRelocation = done;
                    });
                }
            });
        });

        const movePromise = service.changeSavePath(colA, newDir);
        await relocationReserved;

        // 1. Colliding non-direct create is rejected; non-colliding sibling in same folder succeeds.
        await expect(
            service.create({
                draftId: "draft-kiosk-collide",
                savePath: newDir,
                selectedPaths: ["file.bin"],
            }),
        ).rejects.toThrow("다른 다운로드와 겹치는 파일");
        const createdOther = await service.create({
            draftId: "draft-kiosk-other",
            savePath: newDir,
            selectedPaths: ["other.bin"],
        });
        expect(internals.repository.getCollection(createdOther.id)?.savePath).toBe(newDir);

        // 2. Colliding extended share create is rejected without leaving a bundle row.
        await expect(
            service.create({
                draftId: "draft-ext-collide",
                savePath: newDir,
                selectedPaths: ["file.bin"],
            }),
        ).rejects.toThrow("다른 다운로드와 겹치는 파일");
        expect(internals.repository.listBundles()).toHaveLength(0);

        // 3. Colliding .kdx import is rejected without creating a collection row.
        vi.mocked(showOpenDialog)
            .mockResolvedValueOnce({ canceled: false, filePaths: [kdxPath] })
            .mockResolvedValueOnce({ canceled: false, filePaths: [newDir] });
        await expect(service.importCollection()).rejects.toThrow("다른 다운로드와 겹치는 파일");

        // 4. Colliding includeFile and includeFolder are rejected.
        await expect(service.includeFile(colExisting, unselectedFile.id)).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );
        await expect(service.includeFolder(colExisting, "")).rejects.toThrow(
            "다른 다운로드와 겹치는 파일",
        );
        expect(internals.repository.getFile(unselectedFile.id)?.selected).toBe(0);

        releaseRelocation();
        await movePromise;

        expect(internals.repository.getCollection(colA)?.savePath).toBe(path.resolve(newDir));
        const selectedOnFileBin = internals.repository
            .listSelectedUnfinishedFileTargets()
            .filter((target) => target.path === "file.bin");
        expect(selectedOnFileBin).toHaveLength(1);
        expect(selectedOnFileBin[0]?.collectionId).toBe(colA);
    });
});
