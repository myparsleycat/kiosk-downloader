import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@renderer/components/ui/alert-dialog";
import type { DownloadItem } from "@renderer/lib/types";
import { getIpcErrorCause, isSavePathStopConfirmationRequiredError } from "@shared/download-errors";
import { usesRangeDependentControl } from "@shared/share-url";
import * as React from "react";
import { toast } from "sonner";

type PendingChange = {
  item: DownloadItem;
  nextSavePath: string;
};

function normalizePathForCompare(value: string) {
  const normalized = value.trim().replaceAll("\\", "/");
  if (normalized === "/" || /^[a-zA-Z]:\/$/.test(normalized)) {
    return normalized;
  }
  return normalized.replace(/\/+$/, "");
}

function isSameSavePath(left: string, right: string) {
  const a = normalizePathForCompare(left);
  const b = normalizePathForCompare(right);
  if (/^[a-zA-Z]:\//.test(a) || /^[a-zA-Z]:\//.test(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function useChangeDownloadSavePath() {
  const [changingIds, setChangingIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [pendingConfirm, setPendingConfirm] = React.useState<PendingChange | null>(null);
  const [confirming, setConfirming] = React.useState(false);

  const executeChange = React.useCallback(
    async (item: DownloadItem, nextSavePath: string, allowResetNonResumable = false) => {
      setChangingIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
      try {
        await window.api.invoke(
          "download:changeSavePath",
          item.id,
          nextSavePath,
          allowResetNonResumable ? { allowResetNonResumable: true } : undefined,
        );
        toast.success("저장 경로를 변경했습니다");
      } catch (error) {
        if (!allowResetNonResumable && isSavePathStopConfirmationRequiredError(error)) {
          setPendingConfirm({ item, nextSavePath });
          return;
        }
        toast.error("저장 경로를 변경하지 못했습니다", {
          description: getIpcErrorCause(error),
        });
      } finally {
        setChangingIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    },
    [],
  );

  const changeSavePath = React.useCallback(
    async (item: DownloadItem) => {
      if (changingIds.has(item.id)) {
        return;
      }

      let selectedPath: string | undefined;
      try {
        const result = await window.api.invoke("util:showOpenDialog", {
          title: "저장 경로 변경",
          properties: ["openDirectory", "createDirectory"],
          ...(item.savePath.trim() ? { defaultPath: item.savePath.trim() } : {}),
        });
        if (result.canceled || result.filePaths.length === 0) {
          return;
        }
        selectedPath = result.filePaths[0];
      } catch (error) {
        toast.error("폴더 선택 창을 열지 못했습니다", {
          description: getIpcErrorCause(error),
        });
        return;
      }

      if (!selectedPath || isSameSavePath(item.savePath, selectedPath)) {
        return;
      }

      const needsStopConfirmation =
        (item.status === "downloading" || item.status === "inflating") &&
        usesRangeDependentControl(item.collection.provider) &&
        item.transferControl === "stop";
      if (needsStopConfirmation) {
        setPendingConfirm({ item, nextSavePath: selectedPath });
        return;
      }

      await executeChange(item, selectedPath);
    },
    [changingIds, executeChange],
  );

  const confirm = async () => {
    if (!pendingConfirm || confirming) return;
    setConfirming(true);
    try {
      await executeChange(pendingConfirm.item, pendingConfirm.nextSavePath, true);
    } finally {
      setConfirming(false);
      setPendingConfirm(null);
    }
  };

  const isChanging = React.useCallback((id: string) => changingIds.has(id), [changingIds]);

  const dialog = (
    <AlertDialog
      open={pendingConfirm !== null}
      onOpenChange={(open) => {
        if (!open && !confirming) setPendingConfirm(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>저장 경로를 변경하시겠습니까?</AlertDialogTitle>
          <AlertDialogDescription>
            이어받기를 지원하지 않는 진행 중인 파일은 경로를 변경하면 현재 진행 내용이 삭제되고
            0%부터 다시 다운로드됩니다. 이미 완료된 파일은 새 경로로 이동됩니다.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={confirming}>취소</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={confirming}
            isLoading={confirming}
            onClick={() => void confirm()}
          >
            경로 변경
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return {
    changeSavePath,
    isChanging,
    hasChanging: changingIds.size > 0,
    dialog,
    open: pendingConfirm !== null,
  };
}
