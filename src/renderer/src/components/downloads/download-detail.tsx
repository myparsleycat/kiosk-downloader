import { RequestPoolUsageLabel } from "@renderer/components/transfer/request-pool-usage";
import { TransferErrorDialog } from "@renderer/components/transfer/transfer-error-dialog";
import {
  FILE_TREE_RIGHT_COLS,
  FileTree,
  FileTreeLeadColumn,
  type FileTreeError,
  fileTreeGridTemplateColumns,
} from "@renderer/components/tree/file-tree";
import { Button } from "@renderer/components/ui/button";
import { Progress, ProgressLabel, ProgressValue } from "@renderer/components/ui/progress";
import { ScrollArea } from "@renderer/components/ui/scroll-area";
import { Separator } from "@renderer/components/ui/separator";
import { useConfirmDownloadStop } from "@renderer/hooks/use-confirm-download-stop";
import { useSortedTree } from "@renderer/hooks/use-sorted-tree";
import type { DownloadItem, SortDir, SortField } from "@renderer/lib/types";
import { cn } from "@renderer/lib/utils";
import { isCollectionExpiresNever } from "@shared/download-errors";
import { usesRangeDependentControl } from "@shared/share-url";
import { formatSize, formatSpeed, formatTime } from "@shared/utils";
import { isEqual } from "es-toolkit";
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ClockIcon,
  FolderOpenIcon,
  LockIcon,
  PauseIcon,
  PlayIcon,
  ShareIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { MegaQuotaAlert } from "./mega-quota-notice";

export function DownloadDetail({
  item,
  onRemove,
  removing = false,
  onChangeSavePath,
  changingSavePath = false,
}: {
  item: DownloadItem | null;
  onRemove?: (item: DownloadItem) => void;
  removing?: boolean;
  onChangeSavePath?: (item: DownloadItem) => void;
  changingSavePath?: boolean;
}) {
  const [pendingAction, setPendingAction] = React.useState<string | null>(null);
  const [sortField, setSortField] = React.useState<SortField>("name");
  const [sortDir, setSortDir] = React.useState<SortDir>("none");
  const [errorDetails, setErrorDetails] = React.useState<FileTreeError[] | null>(null);
  const { runWithStopConfirmation, dialog: stopDialog } = useConfirmDownloadStop();
  // A change to any other collection field re-sends the whole collection with a freshly
  // deserialized tree; keep the previous reference while the structure is unchanged so sorting
  // and row memoization are not redone.
  const [tree, setTree] = React.useState(item?.collection.tree);
  if (item?.collection.tree !== tree && !isEqual(item?.collection.tree, tree)) {
    setTree(item?.collection.tree);
  }
  const sortedTree = useSortedTree(tree, sortField, sortDir);

  const handleSortClick = (field: SortField) => {
    if (field === sortField) {
      setSortDir((prev) => (prev === "none" ? "desc" : prev === "desc" ? "asc" : "none"));
      return;
    }
    setSortField(field);
    setSortDir("desc");
  };

  if (!item) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        왼쪽에서 컬렉션을 선택하세요
      </div>
    );
  }

  const { collection, progress, status, summary } = item;
  const totalBytes = summary.totalBytes;
  const downloadedBytes = summary.transferredBytes;
  const pct = totalBytes > 0 ? Math.min(100, (downloadedBytes / totalBytes) * 100) : 0;
  const fileCount = summary.totalFiles;
  const completedCount = summary.completedFiles;
  const speedLabel = status === "downloading" ? formatSpeed(item.speedBps) : null;
  const transferControl = usesRangeDependentControl(collection.provider)
    ? item.transferControl
    : ("pause" as const);
  const elapsedLabel =
    item.elapsedMs != null && item.elapsedMs > 0
      ? formatTime(item.elapsedMs / 1000, navigator.language)
      : null;

  const runAction = async (key: string, action: () => Promise<unknown>, success?: string) => {
    if (changingSavePath) return;
    setPendingAction(key);
    try {
      await action();
      if (success) toast.success(success);
    } catch (error) {
      toast.error("작업을 완료하지 못했습니다", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPendingAction(null);
    }
  };

  const expiresLabel = isCollectionExpiresNever(collection.expires)
    ? "없음"
    : new Date(collection.expires * 1000).toLocaleString("ko-KR", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-col gap-3 border-b p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="cn-font-heading truncate text-base font-medium">{collection.name}</h2>
            <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono">
                {collection.provider === "extended"
                  ? "Kiosk Downloader 확장 공유"
                  : collection.provider === "workupload"
                    ? `Workupload · ${collection.shareId}`
                    : collection.provider === "direct"
                      ? `직접 링크 · ${collection.shareId}`
                      : collection.provider === "mega"
                        ? `Mega · ${collection.shareId}`
                        : collection.shareId}
              </span>
              <Separator orientation="vertical" className="h-3" />
              <span className="flex items-center gap-1">
                <ClockIcon className="size-3" />
                만료 {expiresLabel}
              </span>
              {collection.passwordProtected && (
                <>
                  <Separator orientation="vertical" className="h-3" />
                  <span className="flex items-center gap-1">
                    <LockIcon className="size-3" />
                    비밀번호
                  </span>
                </>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {(status === "downloading" || status === "inflating") && transferControl ? (
              <Button
                variant="outline"
                size="sm"
                disabled={changingSavePath}
                isLoading={pendingAction === "pause"}
                onClick={() =>
                  runWithStopConfirmation(transferControl, "collection", () =>
                    runAction("pause", () =>
                      window.api.invoke("download:pauseCollection", item.id),
                    ),
                  )
                }
              >
                {transferControl === "stop" ? (
                  <SquareIcon className="size-3.5" />
                ) : (
                  <PauseIcon className="size-3.5" />
                )}
                {transferControl === "stop" ? "정지" : "일시정지"}
              </Button>
            ) : status === "paused" || status === "queued" || status === "error" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={changingSavePath}
                isLoading={pendingAction === "resume"}
                onClick={() =>
                  runAction(
                    "resume",
                    () =>
                      window.api.invoke("download:resumeCollection", item.id, {
                        force: status === "error",
                      }),
                    status === "error" ? "재시도를 시작했습니다" : undefined,
                  )
                }
              >
                <PlayIcon className="size-3.5" />
                {status === "error"
                  ? "재시도"
                  : status === "paused" && transferControl === "stop"
                    ? "다시 시작"
                    : status === "paused" && transferControl === "pause"
                      ? "이어받기"
                      : "시작"}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={changingSavePath}
              isLoading={pendingAction === "folder"}
              onClick={() =>
                runAction("folder", () => window.api.invoke("download:openFolder", item.id))
              }
            >
              <FolderOpenIcon className="size-3.5" />
              폴더
            </Button>
            {status !== "completed" &&
              collection.provider !== "extended" &&
              collection.provider !== "direct" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={changingSavePath}
                  isLoading={pendingAction === "export"}
                  onClick={() =>
                    runAction("export", async () => {
                      const result = await window.api.invoke("download:exportCollection", item.id);
                      if (result) {
                        toast.success("컬렉션을 내보냈습니다");
                      }
                    })
                  }
                >
                  <ShareIcon className="size-3.5" />
                  내보내기
                </Button>
              )}
            <Button
              variant="ghost"
              size="icon-sm"
              isLoading={removing}
              disabled={removing || changingSavePath || !onRemove}
              onClick={() => onRemove?.(item)}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <Progress value={pct}>
            <ProgressLabel>
              {statusLabel(status, transferControl, usesRangeDependentControl(collection.provider))}
            </ProgressLabel>
            <ProgressValue>{() => `${pct.toFixed(1)}%`}</ProgressValue>
          </Progress>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="flex items-center gap-2">
              <span>
                {completedCount} / {fileCount} 파일
              </span>
              {elapsedLabel && (
                <span className="tabular-nums">
                  {status === "completed" ? "소요" : "경과"} {elapsedLabel}
                </span>
              )}
            </span>
            <span className="flex items-center gap-2 tabular-nums">
              <RequestPoolUsageLabel
                usage={item.requestPoolUsage}
                active={status === "downloading"}
              />
              {speedLabel && <span className="text-primary">{speedLabel}</span>}
              <span>
                {formatSize(downloadedBytes)} / {formatSize(totalBytes)}
              </span>
            </span>
          </div>
          {usesRangeDependentControl(collection.provider) && transferControl === "stop" && (
            <p className="text-xs text-muted-foreground">
              이어받기를 지원하지 않는 서버의 파일은 정지하면 진행 내용이 삭제됩니다.
            </p>
          )}
        </div>

        {status === "error" && item.error && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {item.error}
          </div>
        )}
        {status === "paused" && item.pauseReason && <MegaQuotaAlert reason={item.pauseReason} />}
      </div>

      <ProgressSortHeader field={sortField} dir={sortDir} onSort={handleSortClick} />
      <ScrollArea className="flex-1">
        <div className="p-2">
          <FileTree
            mode="progress"
            downloadId={item.id}
            root={sortedTree ?? collection.tree}
            progress={progress}
            collectionStatus={status}
            provider={collection.provider}
            onPauseFile={
              changingSavePath
                ? undefined
                : (fileId, fileTransferControl) =>
                    runWithStopConfirmation(fileTransferControl, "file", () =>
                      runAction("file", () =>
                        window.api.invoke("download:pauseFile", item.id, fileId),
                      ),
                    )
            }
            onResumeFile={
              changingSavePath
                ? undefined
                : (fileId, force) =>
                    runAction("file", () =>
                      window.api.invoke("download:resumeFile", item.id, fileId, { force }),
                    )
            }
            onIncludeFile={
              changingSavePath
                ? undefined
                : (fileId) =>
                    runAction(
                      "file",
                      () => window.api.invoke("download:includeFile", item.id, fileId),
                      "다운로드 큐에 추가했습니다",
                    )
            }
            onIncludeFolder={
              changingSavePath
                ? undefined
                : (folderPath) =>
                    runAction(
                      "folder",
                      () => window.api.invoke("download:includeFolder", item.id, folderPath),
                      "다운로드 큐에 추가했습니다",
                    )
            }
            onError={setErrorDetails}
          />
        </div>
      </ScrollArea>

      <div className="border-t px-3 py-2">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <FolderOpenIcon className="size-3.5 shrink-0" />
          <span className={cn("min-w-0 flex-1 truncate font-mono")} title={item.savePath}>
            {item.savePath}
          </span>
          <Button
            variant="outline"
            size="xs"
            className="shrink-0"
            disabled={removing || pendingAction !== null || !onChangeSavePath}
            isLoading={changingSavePath}
            onClick={() => onChangeSavePath?.(item)}
          >
            변경
          </Button>
        </div>
      </div>
      {stopDialog}
      <TransferErrorDialog
        title="다운로드 오류 상세"
        errors={errorDetails}
        onOpenChange={(open) => {
          if (!open) setErrorDetails(null);
        }}
      />
    </div>
  );
}

function statusLabel(
  status: DownloadItem["status"],
  transferControl: DownloadItem["transferControl"],
  rangeDependent: boolean,
): string {
  switch (status) {
    case "downloading":
      return "다운로드 중";
    case "inflating":
      return "해제 중";
    case "paused":
      return transferControl === "stop" || (rangeDependent && !transferControl)
        ? "정지"
        : "일시정지";
    case "completed":
      return "완료";
    case "queued":
      return "대기 중";
    case "error":
      return "오류";
    case "expired":
      return "만료";
    default:
      return status;
  }
}

function ProgressSortHeader({
  field,
  dir,
  onSort,
}: {
  field: SortField;
  dir: SortDir;
  onSort: (field: SortField) => void;
}) {
  return (
    <div
      className="grid items-center gap-x-1 border-b px-2 py-1 text-xs text-muted-foreground"
      style={{ gridTemplateColumns: fileTreeGridTemplateColumns(FILE_TREE_RIGHT_COLS.progress) }}
    >
      <FileTreeLeadColumn />
      <SortButton
        label="이름"
        active={dir !== "none" && field === "name"}
        dir={field === "name" ? dir : "none"}
        onClick={() => onSort("name")}
      />
      <span className="text-right text-muted-foreground/60">속도</span>
      <span className="text-right text-muted-foreground/60">진행</span>
      <span className="text-right text-muted-foreground/60">상태</span>
      <span className="text-right text-muted-foreground/60"> </span>
    </div>
  );
}

function SortButton({
  label,
  active,
  dir,
  onClick,
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex shrink-0 items-center gap-1 rounded px-1 py-0.5 font-medium transition-colors hover:bg-muted hover:text-foreground",
        active ? "text-foreground" : "text-muted-foreground",
      )}
      onClick={onClick}
    >
      <span>{label}</span>
      {dir === "asc" ? (
        <ArrowUpIcon className="size-3" />
      ) : dir === "desc" ? (
        <ArrowDownIcon className="size-3" />
      ) : (
        <ArrowUpDownIcon className={cn("size-3", active ? "opacity-100" : "opacity-40")} />
      )}
    </button>
  );
}
