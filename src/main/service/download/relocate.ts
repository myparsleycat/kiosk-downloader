import path from "node:path";

import {
    moveFileExclusive,
    pathExists,
    removeEmptyParentDirs,
    statOrNull,
    type ExclusiveMoveCleanupError,
} from "@main/lib/asar-safe-fs";
import type { FS } from "@main/lib/fs";
import { toErrorMessage } from "@shared/utils";
import originalFs from "original-fs";
import pLimit from "p-limit";

import { getPartDigestPath, getStagingPartPath } from "./part-file";

const RELOCATE_CONCURRENCY = 4;

export type RelocationMove = {
    src: string;
    dest: string;
};

export type RelocationPlan = {
    oldSavePath: string;
    destBasePath: string;
    moves: Array<RelocationMove & { size: number; mtimeMs: number }>;
};

export type RollbackState = "none" | "rolled-back" | "partial-rollback";

export class RelocationMoveError extends Error {
    public readonly rollbackState: RollbackState;
    public readonly movedCount: number;
    public readonly rollbackErrors: Array<{ src: string; dest: string; message: string }>;

    public static isPartialRollback(error: unknown) {
        return error instanceof RelocationMoveError && error.rollbackState === "partial-rollback";
    }

    public constructor(
        message: string,
        details: {
            cause: unknown;
            rollbackState: RollbackState;
            movedCount: number;
            rollbackErrors: Array<{ src: string; dest: string; message: string }>;
        },
    ) {
        super(message, { cause: details.cause });
        this.name = "RelocationMoveError";
        this.rollbackState = details.rollbackState;
        this.movedCount = details.movedCount;
        this.rollbackErrors = details.rollbackErrors;
    }
}

export function normalizeComparablePath(targetPath: string) {
    const resolved = path.resolve(targetPath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Claims are checked and published synchronously. Resolve each distinct directory once per
// snapshot, including the existing prefix of paths that will be created during the move.
export function resolveClaimDirectory(
    directory: string,
    cache?: Map<string, string>,
    unresolved?: Set<string>,
): string {
    const resolved = path.resolve(directory);
    const cached = cache?.get(resolved);
    if (cached) return cached;
    let canonical: string;
    try {
        canonical = originalFs.realpathSync.native(resolved);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const inaccessible = code !== "ENOENT" && code !== "ENOTDIR";
        if (inaccessible && (!unresolved || !code || code.startsWith("ERR_"))) throw error;
        const parent = path.dirname(resolved);
        canonical =
            parent === resolved
                ? resolved
                : path.join(
                      resolveClaimDirectory(parent, cache, unresolved),
                      path.basename(resolved),
                  );
        if (inaccessible && unresolved) {
            unresolved.add(toComparableResolvedKey(resolved));
            unresolved.add(toComparableResolvedKey(canonical));
            // The component-wise resolver can still identify a junction when native lookup fails.
            try {
                canonical = originalFs.realpathSync(resolved);
                unresolved.add(toComparableResolvedKey(canonical));
            } catch (lookupError) {
                if (!(lookupError as NodeJS.ErrnoException).code) throw lookupError;
            }
        }
    }
    cache?.set(resolved, canonical);
    return canonical;
}

function resolveClaimFile(file: string, cache?: Map<string, string>, unresolved?: Set<string>) {
    const resolved = path.resolve(file);
    return path.join(
        resolveClaimDirectory(path.dirname(resolved), cache, unresolved),
        path.basename(resolved),
    );
}

export function isSamePath(left: string, right: string) {
    return normalizeComparablePath(left) === normalizeComparablePath(right);
}

export function isPathInside(candidate: string, parent: string) {
    const rel = path.relative(normalizeComparablePath(parent), normalizeComparablePath(candidate));
    return (
        rel !== "" &&
        rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !rel.startsWith("../") &&
        !path.isAbsolute(rel)
    );
}

export function isSameOrInside(candidate: string, parent: string) {
    return isSamePath(candidate, parent) || isPathInside(candidate, parent);
}

export type PathClaimInput = {
    savePaths?: Iterable<string>;
    files?: Iterable<string>;
    exclusiveDirs?: Iterable<string>;
};

export type NormalizedPathClaim = {
    savePaths: Map<string, string>;
    savePathAncestors: Map<string, string>;
    files: Map<string, string>;
    fileAncestors: Map<string, string>;
    exclusiveDirs: Map<string, string>;
    exclusiveDirAncestors: Map<string, string>;
    directories: Map<string, string>;
    unresolvedDirs: Set<string>;
};

export type DirectTargetConflict =
    | "none"
    | "renameable"
    | "blocked-exclusive-dir"
    | "blocked-ancestor-file";

function toComparableResolvedKey(resolvedPath: string) {
    if (process.platform === "darwin") return resolvedPath.normalize("NFC").toLowerCase();
    return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function addStrictAncestors(resolvedPath: string, ancestors: Map<string, string>) {
    let current = path.dirname(resolvedPath);
    if (current === resolvedPath) {
        return;
    }
    while (true) {
        const key = toComparableResolvedKey(current);
        if (ancestors.has(key)) {
            break;
        }
        ancestors.set(key, current);
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
}

function hasPathAtOrAbove(
    targetPath: string,
    targets: ReadonlyMap<string, unknown> | ReadonlySet<string>,
) {
    if (targets.size === 0) {
        return false;
    }
    let current = path.resolve(targetPath);
    while (true) {
        if (targets.has(toComparableResolvedKey(current))) {
            return true;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            return false;
        }
        current = parent;
    }
}

function formatConflictLabel(destBasePath: string, targetPath: string) {
    return isPathInside(targetPath, destBasePath)
        ? path.relative(destBasePath, targetPath)
        : path.basename(targetPath);
}

export function createNormalizedPathClaim(
    input: PathClaimInput = {},
    mode: "active" | "persisted" = "active",
): NormalizedPathClaim {
    const claim: NormalizedPathClaim = {
        savePaths: new Map(),
        savePathAncestors: new Map(),
        files: new Map(),
        fileAncestors: new Map(),
        exclusiveDirs: new Map(),
        exclusiveDirAncestors: new Map(),
        directories: new Map(),
        unresolvedDirs: new Set(),
    };
    addClaimPaths(claim, input, mode === "persisted" ? claim.unresolvedDirs : undefined);
    // A best-effort historical prefix must never stand in for a live path lookup.
    if (claim.unresolvedDirs.size > 0) claim.directories.clear();
    return claim;
}

function addClaimPaths(
    claim: NormalizedPathClaim,
    input: PathClaimInput,
    unresolved?: Set<string>,
) {
    for (const savePath of input.savePaths ?? []) {
        const resolved = resolveClaimDirectory(savePath, claim.directories, unresolved);
        claim.savePaths.set(toComparableResolvedKey(resolved), resolved);
        addStrictAncestors(resolved, claim.savePathAncestors);
    }
    for (const file of input.files ?? []) {
        const resolved = resolveClaimFile(file, claim.directories, unresolved);
        claim.files.set(toComparableResolvedKey(resolved), resolved);
        addStrictAncestors(resolved, claim.fileAncestors);
    }
    for (const dir of input.exclusiveDirs ?? []) {
        const resolved = resolveClaimDirectory(dir, claim.directories, unresolved);
        claim.exclusiveDirs.set(toComparableResolvedKey(resolved), resolved);
        addStrictAncestors(resolved, claim.exclusiveDirAncestors);
    }
}

const UNRESOLVED_OWNERSHIP =
    "다른 다운로드의 저장 폴더에 접근할 수 없어 경로가 겹치는지 확인할 수 없습니다.";

function assertResolvedOwnership(candidate: NormalizedPathClaim, other: NormalizedPathClaim) {
    for (const key of other.unresolvedDirs) {
        if (
            candidate.savePaths.has(key) ||
            candidate.savePathAncestors.has(key) ||
            candidate.files.has(key) ||
            candidate.fileAncestors.has(key) ||
            candidate.exclusiveDirs.has(key) ||
            candidate.exclusiveDirAncestors.has(key)
        ) {
            throw new Error(UNRESOLVED_OWNERSHIP);
        }
    }
}

export async function planRelocationMove(
    src: string,
    dest: string,
    oldSavePath: string,
    other: NormalizedPathClaim,
) {
    const stat = await statOrNull(src);
    if (!stat) return null;
    const resolved = resolveClaimFile(src, other.directories);
    if (
        other.files.has(toComparableResolvedKey(resolved)) ||
        hasPathAtOrAbove(resolved, other.unresolvedDirs) ||
        hasPathAtOrAbove(resolved, other.exclusiveDirs)
    ) {
        const label = path.relative(oldSavePath, src) || path.basename(src);
        throw new Error(`다른 다운로드가 사용 중인 파일은 이동할 수 없습니다: ${label}`);
    }
    return { src, dest, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
}

export async function verifyRestoredFiles(plan: RelocationPlan) {
    for (const move of plan.moves) {
        const source = await originalFs.promises.lstat(move.src);
        if (
            !source.isFile() ||
            source.size !== move.size ||
            Math.trunc(source.mtimeMs) !== move.mtimeMs
        ) {
            throw new Error(`원래 파일의 크기와 수정 시각을 확인하세요. ${move.src}`);
        }
        try {
            await originalFs.promises.lstat(move.dest);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
        }
        throw new Error(
            `새 폴더에 파일이 남아 있습니다. 원본을 확인하고 다른 파일은 별도로 보관하세요. ${move.dest}`,
        );
    }
}

export function assertNoPathClaimConflict(
    candidate: NormalizedPathClaim,
    other: NormalizedPathClaim,
    destBasePath: string,
    action: "relocate" | "create" = "relocate",
) {
    assertResolvedOwnership(candidate, other);
    for (const otherDirKey of other.exclusiveDirs.keys()) {
        if (candidate.savePaths.has(otherDirKey) || candidate.savePathAncestors.has(otherDirKey)) {
            throw new Error(
                action === "create"
                    ? "다른 다운로드의 임시 작업 폴더 내부에는 저장할 수 없습니다."
                    : "다른 다운로드의 임시 작업 폴더 내부로는 저장 경로를 변경할 수 없습니다.",
            );
        }
    }

    for (const [saveKey, savePath] of candidate.savePaths) {
        if (other.files.has(saveKey)) {
            throw new Error(
                `선택한 폴더가 다른 다운로드의 파일 경로와 겹칩니다: ${formatConflictLabel(destBasePath, savePath)}`,
            );
        }
    }
    for (const [ancestorKey, ancestorPath] of candidate.savePathAncestors) {
        if (other.files.has(ancestorKey)) {
            throw new Error(
                `선택한 폴더가 다른 다운로드의 파일 경로와 겹칩니다: ${formatConflictLabel(destBasePath, ancestorPath)}`,
            );
        }
    }

    for (const [fileKey, filePath] of candidate.files) {
        if (
            other.files.has(fileKey) ||
            other.fileAncestors.has(fileKey) ||
            other.savePaths.has(fileKey) ||
            other.savePathAncestors.has(fileKey)
        ) {
            throw new Error(
                `선택한 폴더에 다른 다운로드와 겹치는 파일이 있습니다: ${formatConflictLabel(destBasePath, filePath)}`,
            );
        }
        if (other.exclusiveDirs.has(fileKey)) {
            throw new Error("다른 다운로드의 임시 작업 폴더와 경로가 겹칩니다.");
        }
    }

    for (const [ancestorKey, ancestorPath] of candidate.fileAncestors) {
        if (other.files.has(ancestorKey)) {
            throw new Error(
                `선택한 폴더에 다른 다운로드와 겹치는 파일이 있습니다: ${formatConflictLabel(destBasePath, ancestorPath)}`,
            );
        }
        if (other.exclusiveDirs.has(ancestorKey)) {
            throw new Error("다른 다운로드의 임시 작업 폴더와 경로가 겹칩니다.");
        }
    }

    for (const dirKey of candidate.exclusiveDirs.keys()) {
        if (other.exclusiveDirs.has(dirKey) || other.exclusiveDirAncestors.has(dirKey)) {
            throw new Error("다른 다운로드의 임시 작업 폴더와 경로가 겹칩니다.");
        }
        if (
            other.savePaths.has(dirKey) ||
            other.savePathAncestors.has(dirKey) ||
            other.files.has(dirKey) ||
            other.fileAncestors.has(dirKey)
        ) {
            throw new Error("선택한 폴더의 임시 작업 경로가 다른 다운로드와 겹칩니다.");
        }
    }

    for (const ancestorKey of candidate.exclusiveDirAncestors.keys()) {
        if (other.exclusiveDirs.has(ancestorKey)) {
            throw new Error("다른 다운로드의 임시 작업 폴더와 경로가 겹칩니다.");
        }
    }
}

export function checkDirectTargetFolderConflict(
    targetDir: string,
    savePath: string,
    claim: NormalizedPathClaim,
): Exclude<DirectTargetConflict, "renameable"> {
    const resolvedSave = resolveClaimDirectory(savePath, claim.directories);
    const resolvedTargetDir = resolveClaimDirectory(targetDir, claim.directories);
    if (
        hasPathAtOrAbove(resolvedSave, claim.unresolvedDirs) ||
        hasPathAtOrAbove(resolvedTargetDir, claim.unresolvedDirs)
    ) {
        throw new Error(UNRESOLVED_OWNERSHIP);
    }
    if (
        hasPathAtOrAbove(resolvedSave, claim.exclusiveDirs) ||
        hasPathAtOrAbove(resolvedTargetDir, claim.exclusiveDirs)
    ) {
        return "blocked-exclusive-dir";
    }
    if (
        hasPathAtOrAbove(resolvedSave, claim.files) ||
        hasPathAtOrAbove(resolvedTargetDir, claim.files)
    ) {
        return "blocked-ancestor-file";
    }
    return "none";
}

export function isDirectTargetFileConflict(filePath: string, claim: NormalizedPathClaim) {
    const fileKey = toComparableResolvedKey(resolveClaimFile(filePath, claim.directories));
    return (
        claim.files.has(fileKey) ||
        claim.fileAncestors.has(fileKey) ||
        claim.exclusiveDirs.has(fileKey) ||
        claim.savePaths.has(fileKey) ||
        claim.savePathAncestors.has(fileKey)
    );
}

export class RelocationPathRegistry {
    private readonly reservations = new Map<string, NormalizedPathClaim>();

    public restore(ownerId: string, input: PathClaimInput) {
        this.reservations.set(ownerId, createNormalizedPathClaim(input, "persisted"));
    }

    public reserve(
        ownerId: string,
        input: PathClaimInput,
        otherPersisted: NormalizedPathClaim,
        destBasePath: string,
        sources?: PathClaimInput,
    ) {
        const candidate = createNormalizedPathClaim(input);
        assertNoPathClaimConflict(candidate, otherPersisted, destBasePath);
        // Check persisted source ownership only for files that actually exist and will move.
        if (sources) {
            addClaimPaths(candidate, sources);
            assertResolvedOwnership(candidate, otherPersisted);
        }
        for (const [otherOwner, otherClaim] of this.reservations) {
            if (otherOwner === ownerId) {
                continue;
            }
            assertNoPathClaimConflict(candidate, otherClaim, destBasePath);
        }
        this.reservations.set(ownerId, candidate);
    }

    public release(ownerId: string) {
        this.reservations.delete(ownerId);
    }

    public hasReservations() {
        return this.reservations.size > 0;
    }

    public assertNoConflict(
        input: PathClaimInput,
        destBasePath: string,
        action: "relocate" | "create" = "create",
    ) {
        if (this.reservations.size === 0) {
            return;
        }
        const candidate = createNormalizedPathClaim(input);
        for (const otherClaim of this.reservations.values()) {
            assertNoPathClaimConflict(candidate, otherClaim, destBasePath, action);
        }
    }

    /**
     * Classifies whether `filePath` inside `savePath` collides with an active relocation
     * reservation. Folder-level blocks cannot be resolved by renaming the basename and must be
     * rejected immediately, whereas file-level collisions can be resolved by choosing another name.
     */
    public checkDirectTargetConflict(filePath: string, savePath: string): DirectTargetConflict {
        if (this.reservations.size === 0) {
            return "none";
        }
        const resolvedFile = path.resolve(filePath);
        const targetDir = path.dirname(resolvedFile);

        for (const claim of this.reservations.values()) {
            const folderConflict = checkDirectTargetFolderConflict(targetDir, savePath, claim);
            if (folderConflict !== "none") {
                return folderConflict;
            }
        }

        for (const claim of this.reservations.values()) {
            if (isDirectTargetFileConflict(resolvedFile, claim)) {
                return "renameable";
            }
        }

        return "none";
    }
}

export function getUnfinishedArtifactPaths(finalPath: string) {
    const partPath = `${finalPath}.part`;
    const stagingPath = getStagingPartPath(partPath);
    return [
        partPath,
        getPartDigestPath(partPath),
        stagingPath,
        getPartDigestPath(stagingPath),
    ] as const;
}

export function getAllFileTargetPaths(finalPath: string) {
    return [finalPath, ...getUnfinishedArtifactPaths(finalPath)] as const;
}

export function getBundleSplitTargetPaths(finalPath: string) {
    return [
        finalPath,
        `${finalPath}.part`,
        `${finalPath}.part.progress.json`,
        `${finalPath}.pack-extract.tmp`,
    ] as const;
}

export async function validateTargetDirectory(nextSavePath: string, fsLib: FS) {
    const trimmed = nextSavePath.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
        throw new Error("저장 경로는 절대 경로여야 합니다.");
    }
    const resolved = path.resolve(trimmed);
    const existing = await statOrNull(resolved);
    if (existing !== null) {
        if (!existing.isDirectory()) {
            throw new Error("선택한 경로가 폴더가 아닙니다.");
        }
        if (!(await fsLib.isPathWritable(resolved))) {
            throw new Error("선택한 폴더에 쓰기 권한이 없습니다.");
        }
        return resolved;
    }

    let ancestor = path.dirname(resolved);
    while (true) {
        const ancestorStat = await statOrNull(ancestor);
        if (ancestorStat !== null) {
            if (!ancestorStat.isDirectory()) {
                throw new Error("선택한 경로에 폴더를 만들 수 없습니다.");
            }
            if (!(await fsLib.isPathWritable(ancestor))) {
                throw new Error("선택한 경로에 폴더를 만들 권한이 없습니다.");
            }
            return resolved;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
            throw new Error("선택한 경로에 접근할 수 없습니다.");
        }
        ancestor = parent;
    }
}

export async function assertNoTargetCollisions(options: {
    futureTargets: Iterable<string>;
    otherUnfinishedTargets: ReadonlySet<string>;
    destBasePath: string;
}) {
    const otherAncestors = new Map<string, string>();
    for (const target of options.otherUnfinishedTargets) {
        addStrictAncestors(path.resolve(target), otherAncestors);
    }
    const checked = new Set<string>();
    const checkedAncestorDirs = new Set<string>();

    for (const target of options.futureTargets) {
        const resolved = path.resolve(target);
        const key = normalizeComparablePath(resolved);
        if (checked.has(key)) {
            continue;
        }
        checked.add(key);

        const label = formatConflictLabel(options.destBasePath, resolved);
        const claimKey = toComparableResolvedKey(resolved);
        if (options.otherUnfinishedTargets.has(claimKey) || otherAncestors.has(claimKey)) {
            throw new Error(`선택한 폴더에 다른 다운로드와 겹치는 파일이 있습니다: ${label}`);
        }

        let ancestor = path.dirname(resolved);
        while (true) {
            const ancestorKey = normalizeComparablePath(ancestor);
            if (options.otherUnfinishedTargets.has(toComparableResolvedKey(ancestor))) {
                throw new Error(
                    `선택한 폴더에 다른 다운로드와 겹치는 파일이 있습니다: ${formatConflictLabel(options.destBasePath, ancestor)}`,
                );
            }
            if (isPathInside(ancestor, options.destBasePath)) {
                if (!checkedAncestorDirs.has(ancestorKey)) {
                    checkedAncestorDirs.add(ancestorKey);
                    const stat = await statOrNull(ancestor);
                    if (stat !== null && !stat.isDirectory()) {
                        throw new Error(
                            `선택한 폴더에 같은 이름의 파일이 이미 존재합니다: ${formatConflictLabel(options.destBasePath, ancestor)}`,
                        );
                    }
                }
            }
            const parent = path.dirname(ancestor);
            if (parent === ancestor) {
                break;
            }
            ancestor = parent;
        }

        if (await pathExists(resolved)) {
            throw new Error(`선택한 폴더에 같은 이름의 파일이 이미 존재합니다: ${label}`);
        }
    }
}

export async function rollbackRelocationMoves(
    moved: readonly RelocationMove[],
    moveFile: (src: string, dest: string) => Promise<void> = moveFileExclusive,
    initialErrors: Array<{ src: string; dest: string; message: string }> = [],
) {
    const rollbackErrors = [...initialErrors];
    for (let index = moved.length - 1; index >= 0; index -= 1) {
        const move = moved[index]!;
        try {
            await moveFile(move.dest, move.src);
        } catch (rollbackError) {
            rollbackErrors.push({
                src: move.dest,
                dest: move.src,
                message: toErrorMessage(rollbackError),
            });
        }
    }
    const rollbackState: RollbackState =
        moved.length === 0 && rollbackErrors.length === 0
            ? "none"
            : rollbackErrors.length === 0
              ? "rolled-back"
              : "partial-rollback";
    return { rollbackState, rollbackErrors };
}

async function collectPreExistingDestDirs(
    moves: readonly RelocationMove[],
    destBasePath: string | undefined,
) {
    if (!destBasePath || moves.length === 0) {
        return new Set<string>();
    }
    const stop = path.resolve(destBasePath);
    const checked = new Set<string>();
    const preExisting = new Set<string>();

    for (const move of moves) {
        let current = path.resolve(path.dirname(move.dest));
        while (true) {
            if (!isPathInside(current, stop)) {
                break;
            }
            const key = normalizeComparablePath(current);
            if (checked.has(key)) {
                break;
            }
            checked.add(key);
            if (await pathExists(current)) {
                preExisting.add(key);
            }
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
    }
    return preExisting;
}

async function cleanupCreatedEmptyDestDirs(
    moves: readonly RelocationMove[],
    destBasePath: string | undefined,
    preExistingDestDirs: ReadonlySet<string>,
) {
    if (!destBasePath || moves.length === 0) {
        return;
    }
    const stop = path.resolve(destBasePath);
    const dirs = [...new Set(moves.map((move) => path.resolve(path.dirname(move.dest))))].toSorted(
        (left, right) => right.length - left.length,
    );
    for (const startDir of dirs) {
        let current = startDir;
        while (true) {
            if (!isPathInside(current, stop)) {
                break;
            }
            if (preExistingDestDirs.has(normalizeComparablePath(current))) {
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
}

export async function executeRelocationMoves(options: {
    moves: RelocationMove[];
    oldSavePath: string;
    destBasePath?: string;
    onCommit?: () => Promise<void> | void;
    moveFile?: (src: string, dest: string) => Promise<void>;
    concurrency?: number;
}): Promise<{ movedCount: number }> {
    const { moves, oldSavePath, destBasePath, onCommit } = options;
    const moveFile = options.moveFile ?? moveFileExclusive;
    const moved: RelocationMove[] = [];
    const cleanupErrors: Array<{ src: string; dest: string; message: string }> = [];
    const preExistingDestDirs = await collectPreExistingDestDirs(moves, destBasePath);

    if (moves.length > 0) {
        const limit = pLimit(options.concurrency ?? RELOCATE_CONCURRENCY);
        let aborted = false;
        let firstError: unknown = null;

        await Promise.allSettled(
            moves.map((move) =>
                limit(async () => {
                    if (aborted) {
                        return;
                    }
                    try {
                        await moveFile(move.src, move.dest);
                        moved.push(move);
                    } catch (error) {
                        const cleanup = error as ExclusiveMoveCleanupError | undefined;
                        if (cleanup?.cleanupFailedDest) {
                            cleanupErrors.push({
                                src: move.src,
                                dest: cleanup.cleanupFailedDest,
                                message: cleanup.cleanupError ?? toErrorMessage(error),
                            });
                        }
                        if (!aborted) {
                            aborted = true;
                            firstError = error;
                        }
                    }
                }),
            ),
        );

        if (firstError !== null) {
            const { rollbackState, rollbackErrors } = await rollbackRelocationMoves(
                moved,
                moveFile,
                cleanupErrors,
            );
            await cleanupCreatedEmptyDestDirs(moves, destBasePath, preExistingDestDirs);
            throw new RelocationMoveError(toErrorMessage(firstError), {
                cause: firstError,
                rollbackState,
                movedCount: moved.length,
                rollbackErrors,
            });
        }
    }

    if (onCommit) {
        try {
            await onCommit();
        } catch (commitError) {
            const { rollbackState, rollbackErrors } = await rollbackRelocationMoves(
                moved,
                moveFile,
            );
            await cleanupCreatedEmptyDestDirs(moves, destBasePath, preExistingDestDirs);
            throw new RelocationMoveError(toErrorMessage(commitError), {
                cause: commitError,
                rollbackState,
                movedCount: moved.length,
                rollbackErrors,
            });
        }
    }

    if (moved.length > 0) {
        const parentDirs = [...new Set(moves.map((move) => path.dirname(move.src)))].toSorted(
            (left, right) => right.length - left.length,
        );
        for (const dir of parentDirs) {
            await removeEmptyParentDirs(dir, oldSavePath);
        }
    }

    return { movedCount: moved.length };
}
