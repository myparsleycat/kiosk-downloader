import fs from "node:fs";
import path from "node:path";

import fse from "fs-extra";
import originalFs from "original-fs";

/*
 * Electron patches `fs` so that any path with a `*.asar` segment is opened as an archive.
 * Downloaded files can legitimately be named that way (e.g. an Electron game's
 * `resources/app.asar`), and moving or checking them then fails with "Invalid package".
 * For such paths these helpers run the plain filesystem calls synchronously with
 * `process.noAsar` set, so the switch never leaks into other concurrent work.
 * Paths without an `.asar` segment keep the original fs-extra behaviour.
 */
const ASAR_SEGMENT = /\.asar(?:[\\/]|$)/i;

export function isAsarPath(filePath: string) {
    return ASAR_SEGMENT.test(filePath);
}

function withoutAsar<T>(fn: () => T): T {
    const previous = process.noAsar;
    process.noAsar = true;
    try {
        return fn();
    } finally {
        process.noAsar = previous;
    }
}

function hasErrorCode(error: unknown, code: string) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

/** Moves a file onto `dest`, replacing it, creating parent directories as needed. */
export async function moveFileOverwrite(src: string, dest: string) {
    if (!isAsarPath(src) && !isAsarPath(dest)) {
        await fse.ensureDir(path.dirname(dest));
        await fse.move(src, dest, { overwrite: true });
        return;
    }
    withoutAsar(() => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try {
            fs.renameSync(src, dest);
        } catch (error) {
            if (!hasErrorCode(error, "EXDEV")) {
                throw error;
            }
            fs.copyFileSync(src, dest);
            fs.unlinkSync(src);
        }
    });
}

/** Creates (or truncates) an empty file, creating parent directories as needed. */
export async function writeEmptyFile(filePath: string) {
    if (!isAsarPath(filePath)) {
        await fse.outputFile(filePath, "");
        return;
    }
    withoutAsar(() => {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, "");
    });
}

/** `stat` that returns null when the path cannot be read. */
export async function statOrNull(filePath: string): Promise<fs.Stats | null> {
    if (!isAsarPath(filePath)) {
        return fse.stat(filePath).catch(() => null);
    }
    return withoutAsar(() => {
        try {
            return fs.statSync(filePath);
        } catch {
            return null;
        }
    });
}

export async function pathExists(filePath: string) {
    return (await statOrNull(filePath)) !== null;
}

const LINK_FALLBACK_CODES = new Set([
    "EXDEV",
    "EPERM",
    "ENOTSUP",
    "EOPNOTSUPP",
    "EMLINK",
    "EINVAL",
    "ENOSYS",
]);

export type ExclusiveMoveCleanupError = NodeJS.ErrnoException & {
    cleanupFailedDest?: string;
    cleanupError?: string;
};

/**
 * Atomically moves `src` to `dest` without overwriting an existing `dest`.
 * Uses hard-link + unlink on the same filesystem so `dest` existence fails atomically with
 * `EEXIST`, and falls back to `COPYFILE_EXCL` + unlink across devices or filesystems without
 * hard-link support. If unlinking `src` fails after `dest` was created, `dest` is cleaned up.
 */
export async function moveFileExclusive(src: string, dest: string) {
    await originalFs.promises.mkdir(path.dirname(dest), { recursive: true });
    try {
        await originalFs.promises.link(src, dest);
    } catch (error) {
        const code =
            error && typeof error === "object" && "code" in error && typeof error.code === "string"
                ? error.code
                : null;
        if (!code || !LINK_FALLBACK_CODES.has(code)) {
            throw error;
        }
        try {
            await originalFs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        } catch (copyError) {
            if (!hasErrorCode(copyError, "EEXIST")) {
                await originalFs.promises.unlink(dest).catch(() => undefined);
            }
            throw copyError;
        }
    }

    try {
        await originalFs.promises.unlink(src);
    } catch (unlinkError) {
        try {
            await originalFs.promises.unlink(dest);
        } catch (cleanupError) {
            const unlinkMessage =
                unlinkError instanceof Error ? unlinkError.message : String(unlinkError);
            const cleanupMessage =
                cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            const wrapped = new Error(
                `${unlinkMessage} (cleanup failed for ${dest}: ${cleanupMessage})`,
                { cause: unlinkError },
            ) as ExclusiveMoveCleanupError;
            wrapped.cleanupFailedDest = dest;
            wrapped.cleanupError = cleanupMessage;
            throw wrapped;
        }
        throw unlinkError;
    }
}

/**
 * Recursively removes a directory that may hold `*.asar` files. Patched fs walks into a valid
 * archive as if it were a directory, so removal would fail with ENOTEMPTY and leave it behind.
 */
export async function removeTree(dirPath: string) {
    await originalFs.promises.rm(dirPath, { recursive: true, force: true });
}

/** Lists every file under `dirPath` without traversing into `.asar` archives or symlinks. */
export async function listFilesRecursive(dirPath: string): Promise<string[]> {
    const files: string[] = [];
    const stack = [dirPath];
    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
            entries = await originalFs.promises.readdir(current, { withFileTypes: true });
        } catch (error) {
            if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
                continue;
            }
            throw error;
        }
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else if (entry.isFile() || entry.isSymbolicLink()) {
                files.push(fullPath);
            }
        }
    }
    return files;
}

/** Removes empty directories walking upward from `startDir`, stopping before `stopAtDir`. */
export async function removeEmptyParentDirs(startDir: string, stopAtDir: string) {
    const stop = path.resolve(stopAtDir);
    let current = path.resolve(startDir);
    while (true) {
        const rel = path.relative(stop, current);
        if (
            !rel ||
            rel === ".." ||
            rel.startsWith(`..${path.sep}`) ||
            rel.startsWith("../") ||
            path.isAbsolute(rel)
        ) {
            break;
        }
        try {
            await originalFs.promises.rmdir(current);
        } catch {
            break;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
}
