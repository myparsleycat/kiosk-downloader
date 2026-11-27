import { beforeEach, describe, expect, it, vi } from "vitest";

const autoUpdater = vi.hoisted(() => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const updater = {
        allowDowngrade: true,
        autoInstallOnAppQuit: true,
        disableDifferentialDownload: false,
        autoRunAppAfterInstall: false,
        allowPrerelease: true,
        disableWebInstaller: false,
        forceDevUpdateConfig: false,
        autoDownload: false,
        checkForUpdates: vi.fn(async () => null),
        downloadUpdate: vi.fn(async () => []),
        quitAndInstall: vi.fn(),
        on(event: string, listener: (...args: unknown[]) => void) {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            return updater;
        },
        emit(event: string, ...args: unknown[]) {
            for (const listener of listeners.get(event) ?? []) {
                listener(...args);
            }
        },
        reset() {
            listeners.clear();
            updater.checkForUpdates.mockClear();
        },
    };
    return updater;
});

vi.mock("node:module", () => ({
    createRequire: () => () => ({ autoUpdater }),
}));

vi.mock("electron", () => ({
    app: {
        isPackaged: true,
        getVersion: vi.fn(() => "1.0.0"),
        getPath: vi.fn(() => "/user-data"),
        removeAllListeners: vi.fn(),
        exit: vi.fn(),
    },
    BrowserWindow: class {
        public static getAllWindows() {
            return [];
        }
    },
}));

vi.mock("@main/lib/isDev", () => ({ default: false }));
vi.mock("@main/lib/isPortable", () => ({ isPortable: () => false }));
vi.mock("./util", () => ({ openExternal: vi.fn(async () => {}) }));

const { TUFError } = await vi.importActual<typeof import("sigstore")>("sigstore");

const verifyUpdateProvenance = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./provenance", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./provenance")>()),
    verifyUpdateProvenance,
}));

import type { KioskDownloader } from "..";

import { SigstoreTrustUnavailableError } from "./provenance";
import { Updater } from "./updater";

function createUpdater() {
    const logger = { debug: vi.fn(), error: vi.fn() };
    const broadcast = vi.fn();
    const controlRequest = vi.fn(async (_url: string) => new Response('{"bundle":true}'));
    const setting = { get: vi.fn(async (): Promise<string> => "notify") };
    const kd = {
        setting,
        logger,
        ipc: { broadcast, postMessageToWindow: vi.fn() },
        lib: { db: { settings: { getValue: vi.fn(async () => "en") } } },
        window: { main: { window: null, createMainWindow: vi.fn(async () => null) } },
        http: {
            request: vi.fn(),
            controlRequest,
            consumeControlResponse: vi.fn(
                async (
                    url: string,
                    _options: unknown,
                    consume: (response: Response) => Promise<unknown>,
                ) => consume(await controlRequest(url)),
            ),
        },
    } as unknown as KioskDownloader;
    const updater = new Updater(kd);
    vi.spyOn(updater, "getStrategy").mockReturnValue("nsis");
    (
        updater as unknown as {
            registerNsisListeners(): void;
        }
    ).registerNsisListeners();
    return { updater, logger, broadcast, controlRequest, setting };
}

describe("Updater NSIS events", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        autoUpdater.reset();
    });

    it("recovers from a malformed update-available payload without an unhandled rejection", async () => {
        const { updater, logger, broadcast } = createUpdater();
        const unhandledRejection = vi.fn();
        process.on("unhandledRejection", unhandledRejection);

        try {
            await updater.checkForUpdates(true);
            expect((await updater.getStatus()).isChecking).toBe(true);

            autoUpdater.emit("update-available", {});

            await vi.waitFor(async () => {
                expect((await updater.getStatus()).isChecking).toBe(false);
            });
            await new Promise<void>((resolve) => setImmediate(resolve));

            expect(unhandledRejection).not.toHaveBeenCalled();
            expect(broadcast).toHaveBeenCalledWith(
                "updater:status-changed",
                expect.objectContaining({ isChecking: false }),
            );
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    event: "update-available",
                    stage: "process-update-info",
                }),
                "updater.updateAvailable",
            );
            expect(logger.error).toHaveBeenCalledWith(expect.any(Error), "updater.updateAvailable");
        } finally {
            process.off("unhandledRejection", unhandledRejection);
        }
    });

    it("marks an update downloaded only after its build provenance verifies", async () => {
        const { updater, controlRequest } = createUpdater();

        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });

        await vi.waitFor(async () => {
            expect((await updater.getStatus()).updateDownloaded).toBe(true);
        });
        expect(controlRequest).toHaveBeenCalledWith(
            "https://github.com/myparsleycat/kiosk-downloader/releases/download/v1.14.0/kiosk-downloader-1.14.0-windows.sigstore.json",
        );
        expect(verifyUpdateProvenance).toHaveBeenCalledWith({
            bundleJSON: '{"bundle":true}',
            file: "/pending/kiosk-downloader-1.14.0-setup.exe",
            subjectName: "kiosk-downloader-1.14.0-setup.exe",
            tufCachePath: expect.stringContaining("sigstore-tuf"),
        });
    });

    it("refuses to install an update whose build provenance fails verification", async () => {
        const { updater, logger } = createUpdater();
        verifyUpdateProvenance.mockRejectedValueOnce(new Error("Attestation does not cover"));
        (updater as unknown as { updateAvailable: boolean }).updateAvailable = true;

        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });

        await vi.waitFor(() => {
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    version: "1.14.0",
                    stage: "verify-provenance",
                    message: "Attestation does not cover",
                }),
                "updater.verifyProvenance",
            );
        });
        const status = await updater.getStatus();
        expect(status.updateDownloaded).toBe(false);
        expect(status.isDownloading).toBe(false);
        await expect(updater.installUpdate()).rejects.toThrow("No update available to install.");
        expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    });

    it("refuses the update when the attestation bundle is missing from the release", async () => {
        const { updater, controlRequest, logger } = createUpdater();
        controlRequest.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });

        await vi.waitFor(() => {
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ stage: "fetch-bundle" }),
                "updater.verifyProvenance",
            );
        });
        expect(verifyUpdateProvenance).not.toHaveBeenCalled();
        expect((await updater.getStatus()).updateDownloaded).toBe(false);
    });

    async function failVerification(
        updater: Updater,
        error: unknown,
        version = "1.14.0",
    ): Promise<void> {
        verifyUpdateProvenance.mockRejectedValueOnce(error);
        autoUpdater.emit("update-downloaded", {
            version,
            downloadedFile: `/pending/kiosk-downloader-${version}-setup.exe`,
        });
        await vi.waitFor(() => {
            expect(verifyUpdateProvenance).toHaveBeenCalled();
        });
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).isDownloading).toBe(false);
        });
        verifyUpdateProvenance.mockClear();
    }

    async function makeUpdateAvailable(updater: Updater, version = "1.14.0") {
        autoUpdater.emit("update-available", { version });
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).releaseVersion).toBe(version);
        });
    }

    it("reports a rejected build to the user once with an error toast and in the status", async () => {
        const { updater, broadcast } = createUpdater();
        await makeUpdateAvailable(updater);

        await failVerification(updater, new Error("Attestation does not cover"));
        await updater.checkForUpdates(true);
        await failVerification(updater, new Error("Attestation does not cover"));

        const toasts = broadcast.mock.calls.filter(([channel]) => channel === "fn:toast");
        expect(toasts).toEqual([
            [
                "fn:toast",
                "업데이트를 설치하지 않았습니다",
                expect.objectContaining({
                    description: expect.stringContaining("v1.14.0"),
                    variant: "error",
                }),
            ],
        ]);
        expect((await updater.getStatus()).verificationFailure).toBe("rejected");
    });

    it.each([
        ["a network failure", () => new TypeError("fetch failed")],
        [
            "unavailable Sigstore trust data",
            () =>
                new SigstoreTrustUnavailableError(
                    new TUFError({ code: "TUF_REFRESH_METADATA_ERROR", message: "refresh failed" }),
                    new Error("no cache"),
                ),
        ],
    ])("retries a build whose verification hit %s on the next check", async (_, error) => {
        const { updater, setting, broadcast } = createUpdater();
        setting.get.mockResolvedValue("auto");
        await makeUpdateAvailable(updater);

        await failVerification(updater, error());
        expect((await updater.getStatus()).verificationFailure).toBe("transient");
        expect(broadcast).toHaveBeenCalledWith(
            "fn:toast",
            "업데이트를 검증하지 못했습니다",
            expect.objectContaining({ variant: "error" }),
        );
        autoUpdater.downloadUpdate.mockClear();

        await updater.checkForUpdates();

        expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    });

    it("treats a bundle server error as transient and a missing bundle as rejected", async () => {
        const { updater, controlRequest } = createUpdater();
        await makeUpdateAvailable(updater);

        controlRequest.mockResolvedValueOnce(new Response("busy", { status: 503 }));
        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).verificationFailure).toBe("transient");
        });

        controlRequest.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).verificationFailure).toBe("rejected");
        });
    });

    it("looks past a rejected build for a newer release instead of re-verifying it", async () => {
        const { updater, setting } = createUpdater();
        setting.get.mockResolvedValue("auto");
        await makeUpdateAvailable(updater);
        await failVerification(updater, new Error("Attestation does not cover"));
        autoUpdater.downloadUpdate.mockClear();
        autoUpdater.checkForUpdates.mockClear();

        await updater.checkForUpdates();

        expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
        expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
        expect(autoUpdater.autoDownload).toBe(false);

        await makeUpdateAvailable(updater, "1.14.1");
        await vi.waitFor(() => {
            expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
        });
        expect((await updater.getStatus()).verificationFailure).toBeNull();
    });

    it("lets the user retry a rejected build", async () => {
        const { updater, setting } = createUpdater();
        setting.get.mockResolvedValue("auto");
        await makeUpdateAvailable(updater);
        await failVerification(updater, new Error("Attestation does not cover"));
        autoUpdater.downloadUpdate.mockClear();

        await updater.checkForUpdates(true);

        expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    });

    it("does not start another download while a cached update is being verified", async () => {
        const { updater, setting } = createUpdater();
        setting.get.mockResolvedValue("auto");
        autoUpdater.emit("update-available", { version: "1.14.0" });
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).updateAvailable).toBe(true);
        });
        let finishVerification = () => {};
        verifyUpdateProvenance.mockImplementationOnce(
            () => new Promise<void>((resolve) => (finishVerification = resolve)),
        );
        autoUpdater.downloadUpdate.mockClear();

        autoUpdater.emit("update-downloaded", {
            version: "1.14.0",
            downloadedFile: "/pending/kiosk-downloader-1.14.0-setup.exe",
        });
        expect((await updater.getStatus()).isDownloading).toBe(true);
        await updater.checkForUpdates(true);
        expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();

        await vi.waitFor(() => {
            expect(verifyUpdateProvenance).toHaveBeenCalled();
        });
        finishVerification();
        await vi.waitFor(async () => {
            expect((await updater.getStatus()).updateDownloaded).toBe(true);
        });
    });
});
