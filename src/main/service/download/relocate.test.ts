import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { moveFileExclusive, pathExists, statOrNull } from "@main/lib/asar-safe-fs";
import fse from "fs-extra";
import originalFs from "original-fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    RelocationMoveError,
    RelocationPathRegistry,
    assertNoTargetCollisions,
    createNormalizedPathClaim,
    executeRelocationMoves,
    isDirectTargetFileConflict,
    isPathInside,
    normalizeComparablePath,
} from "./relocate";

describe("download relocation helpers", () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await fse.mkdtemp(path.join(os.tmpdir(), "kd-relocate-"));
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fse.remove(tempDir);
    });

    it("moves .asar files without overwriting and cleans only empty child directories", async () => {
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        const srcAsar = path.join(oldDir, "resources", "app.asar");
        const destAsar = path.join(newDir, "resources", "app.asar");
        const unrelated = path.join(oldDir, "keep.txt");
        await fse.outputFile(srcAsar, "asar-payload");
        await fse.outputFile(unrelated, "unrelated");

        const result = await executeRelocationMoves({
            moves: [{ src: srcAsar, dest: destAsar }],
            oldSavePath: oldDir,
        });

        expect(result.movedCount).toBe(1);
        expect(await pathExists(srcAsar)).toBe(false);
        expect((await statOrNull(destAsar))?.size).toBe("asar-payload".length);
        expect(await pathExists(path.join(oldDir, "resources"))).toBe(false);
        expect(await pathExists(oldDir)).toBe(true);
        expect(await fse.readFile(unrelated, "utf8")).toBe("unrelated");
    });

    it("refuses to overwrite existing destination files", async () => {
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        const src = path.join(oldDir, "a.bin");
        const dest = path.join(newDir, "a.bin");
        await fse.outputFile(src, "source");
        await fse.outputFile(dest, "existing");

        await expect(
            assertNoTargetCollisions({
                futureTargets: [dest],
                otherUnfinishedTargets: new Set(),
                destBasePath: newDir,
            }),
        ).rejects.toThrow("이미 존재합니다");

        await expect(moveFileExclusive(src, dest)).rejects.toMatchObject({ code: "EEXIST" });
        expect(await fse.readFile(src, "utf8")).toBe("source");
        expect(await fse.readFile(dest, "utf8")).toBe("existing");
    });

    it("rejects collisions with another unfinished collection target", async () => {
        const newDir = path.join(tempDir, "new");
        const dest = path.join(newDir, "shared.bin");

        await expect(
            assertNoTargetCollisions({
                futureTargets: [dest],
                otherUnfinishedTargets: new Set([normalizeComparablePath(dest)]),
                destBasePath: newDir,
            }),
        ).rejects.toThrow("다른 다운로드와 겹치는 파일");
    });

    it("rolls back already moved files when a later move fails", async () => {
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        const src1 = path.join(oldDir, "sub", "one.bin");
        const src2 = path.join(oldDir, "sub", "two.bin");
        const dest1 = path.join(newDir, "sub", "one.bin");
        const dest2 = path.join(newDir, "sub", "two.bin");
        await fse.outputFile(src1, "first");
        await fse.outputFile(src2, "second");

        let callCount = 0;
        let caught: unknown;
        try {
            await executeRelocationMoves({
                moves: [
                    { src: src1, dest: dest1 },
                    { src: src2, dest: dest2 },
                ],
                oldSavePath: oldDir,
                concurrency: 1,
                moveFile: async (src, dest) => {
                    callCount += 1;
                    if (callCount === 2) {
                        throw new Error("Simulated ENOSPC");
                    }
                    await moveFileExclusive(src, dest);
                },
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(RelocationMoveError);
        expect((caught as RelocationMoveError).rollbackState).toBe("rolled-back");
        expect((caught as RelocationMoveError).movedCount).toBe(1);
        expect(fs.readFileSync(src1, "utf8")).toBe("first");
        expect(fs.readFileSync(src2, "utf8")).toBe("second");
        expect(await pathExists(dest1)).toBe(false);
        expect(await pathExists(dest2)).toBe(false);
    });

    it("rolls back all moved files when onCommit fails and preserves newly created files at src", async () => {
        const oldDir = path.join(tempDir, "old");
        const newDir = path.join(tempDir, "new");
        const src1 = path.join(oldDir, "sub", "one.bin");
        const src2 = path.join(oldDir, "sub", "two.bin");
        const dest1 = path.join(newDir, "sub", "one.bin");
        const dest2 = path.join(newDir, "sub", "two.bin");
        await fse.outputFile(src1, "first");
        await fse.outputFile(src2, "second");

        let caught: unknown;
        try {
            await executeRelocationMoves({
                moves: [
                    { src: src1, dest: dest1 },
                    { src: src2, dest: dest2 },
                ],
                oldSavePath: oldDir,
                onCommit: async () => {
                    // Simulate another actor creating a file at src1 before rollback runs.
                    await fse.outputFile(src1, "newer-file");
                    throw new Error("SQLITE_BUSY");
                },
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(RelocationMoveError);
        const moveError = caught as RelocationMoveError;
        expect(moveError.message).toBe("SQLITE_BUSY");
        expect(moveError.rollbackState).toBe("partial-rollback");
        expect(moveError.rollbackErrors).toHaveLength(1);
        expect(fs.readFileSync(src2, "utf8")).toBe("second");
        expect(await pathExists(dest2)).toBe(false);
        // Newly created file at src1 was not overwritten; moved original stays safely at dest1.
        expect(fs.readFileSync(src1, "utf8")).toBe("newer-file");
        expect(fs.readFileSync(dest1, "utf8")).toBe("first");
    });

    it("leaves the destination untouched when an exclusive copy fails before creating it", async () => {
        const src = path.join(tempDir, "source");
        const dest = path.join(tempDir, "destination");
        await fse.writeFile(src, "payload");
        await fse.writeFile(dest, "existing");
        vi.spyOn(originalFs.promises, "link").mockRejectedValueOnce(
            Object.assign(new Error("cross-device link"), { code: "EXDEV" }),
        );
        const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
        vi.spyOn(originalFs.promises, "copyFile").mockRejectedValueOnce(denied);

        await expect(moveFileExclusive(src, dest)).rejects.toBe(denied);
        expect(await fse.readFile(dest, "utf8")).toBe("existing");
        expect(await fse.readFile(src, "utf8")).toBe("payload");
    });

    it.each(["link", "copy"])(
        "retains a replaced destination when unlinking the source fails after %s",
        async (method) => {
            const oldDir = path.join(tempDir, "old");
            const newDir = path.join(tempDir, "new");
            const src = path.join(oldDir, "big.bin");
            const dest = path.join(newDir, "big.bin");
            await fse.outputFile(src, "payload");

            const ebusy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
            if (method === "copy") {
                vi.spyOn(originalFs.promises, "link").mockRejectedValueOnce(
                    Object.assign(new Error("cross-device link"), { code: "EXDEV" }),
                );
            }
            const realUnlink = originalFs.promises.unlink.bind(originalFs.promises);
            vi.spyOn(originalFs.promises, "unlink").mockImplementation(async (target) => {
                if (path.resolve(String(target)) === path.resolve(src)) {
                    await realUnlink(dest);
                    await fse.writeFile(dest, "replacement");
                    throw ebusy;
                }
                return realUnlink(target);
            });

            await expect(
                executeRelocationMoves({
                    moves: [{ src, dest }],
                    oldSavePath: oldDir,
                }),
            ).rejects.toMatchObject({
                cause: { code: "EBUSY", cleanupFailedDest: dest },
                rollbackState: "partial-rollback",
                rollbackErrors: [{ src, dest, message: expect.stringContaining(dest) }],
            });
            expect(fs.readFileSync(src, "utf8")).toBe("payload");
            expect(await fse.readFile(dest, "utf8")).toBe("replacement");
        },
    );

    it("treats '..'-prefixed child folders as inside the parent while rejecting parent traversal", async () => {
        const parent = path.join(tempDir, "kdtmp-12345678");
        const dotDotChild = path.join(parent, "..photos");
        const outside = path.join(tempDir, "..photos");

        expect(isPathInside(dotDotChild, parent)).toBe(true);
        expect(isPathInside(path.join(dotDotChild, "img.bin"), parent)).toBe(true);
        expect(isPathInside(parent, parent)).toBe(false);
        expect(isPathInside(tempDir, parent)).toBe(false);
        expect(isPathInside(outside, parent)).toBe(false);

        const oldDir = path.join(tempDir, "clean-old");
        const newDir = path.join(tempDir, "clean-new");
        const src = path.join(oldDir, "..photos", "pic.bin");
        const dest = path.join(newDir, "..photos", "pic.bin");
        await fse.outputFile(src, "img");

        await executeRelocationMoves({
            moves: [{ src, dest }],
            oldSavePath: oldDir,
            destBasePath: newDir,
        });

        expect(await pathExists(path.join(oldDir, "..photos"))).toBe(false);
        expect(await fse.readFile(dest, "utf8")).toBe("img");
    });

    it("detects file-vs-exclusive-dir reservation conflicts symmetrically regardless of order", () => {
        const targetDir = path.join(tempDir, "sym");
        const tempRoot = path.join(targetDir, "kdtmp-11223344");
        const nestedFile = path.join(tempRoot, "keep.txt");
        const emptyPersisted = createNormalizedPathClaim();

        const registryA = new RelocationPathRegistry();
        registryA.reserve(
            "col-1",
            { savePaths: [targetDir], files: [nestedFile] },
            emptyPersisted,
            targetDir,
        );
        expect(() =>
            registryA.reserve(
                "bundle-1",
                { savePaths: [targetDir], exclusiveDirs: [tempRoot] },
                emptyPersisted,
                targetDir,
            ),
        ).toThrow("임시 작업 경로가 다른 다운로드와 겹칩니다");

        const registryB = new RelocationPathRegistry();
        registryB.reserve(
            "bundle-1",
            { savePaths: [targetDir], exclusiveDirs: [tempRoot] },
            emptyPersisted,
            targetDir,
        );
        expect(() =>
            registryB.reserve(
                "col-1",
                { savePaths: [targetDir], files: [nestedFile] },
                emptyPersisted,
                targetDir,
            ),
        ).toThrow("다른 다운로드의 임시 작업 폴더와 경로가 겹칩니다");
    });

    it("rejects bidirectional file-vs-ancestor-directory conflicts across claims and disk targets", async () => {
        const targetDir = path.join(tempDir, "ancestor-conflict");
        const flatFile = path.join(targetDir, "done.bin");
        const nestedFile = path.join(targetDir, "done.bin", "child.bin");
        const emptyPersisted = createNormalizedPathClaim();

        const registryA = new RelocationPathRegistry();
        registryA.reserve(
            "col-nested",
            { savePaths: [targetDir], files: [nestedFile] },
            emptyPersisted,
            targetDir,
        );
        expect(() =>
            registryA.reserve(
                "col-flat",
                { savePaths: [targetDir], files: [flatFile] },
                emptyPersisted,
                targetDir,
            ),
        ).toThrow("다른 다운로드와 겹치는 파일");

        const registryB = new RelocationPathRegistry();
        registryB.reserve(
            "col-flat",
            { savePaths: [targetDir], files: [flatFile] },
            emptyPersisted,
            targetDir,
        );
        expect(() =>
            registryB.reserve(
                "col-nested",
                { savePaths: [targetDir], files: [nestedFile] },
                emptyPersisted,
                targetDir,
            ),
        ).toThrow("다른 다운로드와 겹치는 파일");

        await expect(
            assertNoTargetCollisions({
                futureTargets: [flatFile],
                otherUnfinishedTargets: new Set([normalizeComparablePath(nestedFile)]),
                destBasePath: targetDir,
            }),
        ).rejects.toThrow("다른 다운로드와 겹치는 파일");

        await expect(
            assertNoTargetCollisions({
                futureTargets: [nestedFile],
                otherUnfinishedTargets: new Set([normalizeComparablePath(flatFile)]),
                destBasePath: targetDir,
            }),
        ).rejects.toThrow("다른 다운로드와 겹치는 파일");
    });

    it("avoids differently cased persisted and reserved Direct targets on macOS", () => {
        vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
        try {
            const input = { files: [path.join(tempDir, "Folder", "Report.bin")] };
            const target = path.join(tempDir, "folder", "REPORT.BIN");
            const registry = new RelocationPathRegistry();
            registry.reserve("moving", input, createNormalizedPathClaim(), tempDir);

            expect(isDirectTargetFileConflict(target, createNormalizedPathClaim(input))).toBe(true);
            expect(registry.checkDirectTargetConflict(target, tempDir)).toBe("renameable");
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("distinguishes renameable direct target conflicts from folder-level blocks", async () => {
        const root = path.join(tempDir, "direct-classify");
        await fse.ensureDir(root);
        const alias = path.join(tempDir, "alias");
        await fse.symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
        const tempRoot = path.join(root, "kdtmp-12345678");
        const reservedFile = path.join(root, "taken.bin");
        const registry = new RelocationPathRegistry();
        registry.reserve(
            "bundle-1",
            { savePaths: [root], files: [reservedFile], exclusiveDirs: [tempRoot] },
            createNormalizedPathClaim(),
            root,
        );

        expect(registry.checkDirectTargetConflict(path.join(tempRoot, "a.bin"), tempRoot)).toBe(
            "blocked-exclusive-dir",
        );
        expect(
            registry.checkDirectTargetConflict(path.join(reservedFile, "a.bin"), reservedFile),
        ).toBe("blocked-ancestor-file");
        expect(registry.checkDirectTargetConflict(tempRoot, root)).toBe("renameable");
        expect(registry.checkDirectTargetConflict(reservedFile, root)).toBe("renameable");
        expect(registry.checkDirectTargetConflict(path.join(alias, "taken.bin"), alias)).toBe(
            "renameable",
        );
        const nested = path.join(alias, "kdtmp-12345678", "missing");
        expect(registry.checkDirectTargetConflict(path.join(nested, "a.bin"), nested)).toBe(
            "blocked-exclusive-dir",
        );
        expect(registry.checkDirectTargetConflict(path.join(root, "free.bin"), root)).toBe("none");
    });
});
