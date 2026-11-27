import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sigstore = vi.hoisted(() => {
    class TUFError extends Error {
        public readonly code: string;
        public override readonly cause: unknown;
        public constructor(input: { code: string; message: string; cause?: unknown }) {
            super(input.message);
            this.code = input.code;
            this.cause = input.cause;
        }
    }
    return { TUFError, verify: vi.fn(async () => ({})) };
});

vi.mock("sigstore", () => sigstore);

import {
    SigstoreTrustUnavailableError,
    verifyUpdateProvenance,
    windowsAttestationBundleUrl,
    windowsInstallerName,
} from "./provenance";

const INSTALLER = windowsInstallerName("1.14.0");
const CONTENT = "installer bytes";
const DIGEST = createHash("sha256").update(CONTENT).digest("hex");

function bundleJSON(statement: unknown) {
    return JSON.stringify({
        mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
        dsseEnvelope: {
            payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
            payloadType: "application/vnd.in-toto+json",
            signatures: [],
        },
    });
}

function provenance(subject: Array<{ name: string; sha256: string }>) {
    return {
        _type: "https://in-toto.io/Statement/v1",
        predicateType: "https://slsa.dev/provenance/v1",
        subject: subject.map((item) => ({ name: item.name, digest: { sha256: item.sha256 } })),
    };
}

describe("verifyUpdateProvenance", () => {
    let dir: string;
    let file: string;

    beforeEach(async () => {
        vi.clearAllMocks();
        dir = await fsp.mkdtemp(path.join(os.tmpdir(), "kd-provenance-"));
        file = path.join(dir, INSTALLER);
        await fsp.writeFile(file, CONTENT);
    });

    afterEach(async () => {
        await fsp.rm(dir, { recursive: true, force: true });
    });

    function run(statement: unknown) {
        return verifyUpdateProvenance({
            bundleJSON: bundleJSON(statement),
            file,
            subjectName: INSTALLER,
            tufCachePath: dir,
        });
    }

    it("accepts a statement that attests the installer digest under its versioned name", async () => {
        await run(
            provenance([
                { name: "kiosk-downloader-1.14.0-portable.exe", sha256: "00" },
                { name: INSTALLER, sha256: DIGEST },
            ]),
        );

        expect(sigstore.verify).toHaveBeenCalledWith(
            expect.objectContaining({ dsseEnvelope: expect.any(Object) }),
            expect.objectContaining({
                certificateIssuer: "https://token.actions.githubusercontent.com",
                certificateIdentityURI:
                    "^https://github\\.com/myparsleycat/kiosk-downloader/\\.github/workflows/release\\.yml@refs/heads/main$",
                certificateOIDs: { "1.3.6.1.4.1.57264.1.11": "\u000c\u000dgithub-hosted" },
                tufCachePath: dir,
            }),
        );
    });

    it("rejects a digest that does not match the downloaded file", async () => {
        await expect(
            run(provenance([{ name: INSTALLER, sha256: "ab".repeat(32) }])),
        ).rejects.toThrow(`Attestation does not cover ${INSTALLER} with sha256 ${DIGEST}`);
    });

    it("rejects an older attested build republished under a newer version", async () => {
        await expect(
            run(provenance([{ name: windowsInstallerName("1.13.3"), sha256: DIGEST }])),
        ).rejects.toThrow("Attestation does not cover");
    });

    it("rejects statements that are not SLSA provenance", async () => {
        await expect(
            run({
                ...provenance([{ name: INSTALLER, sha256: DIGEST }]),
                predicateType: "https://spdx.dev/Document/v2.3",
            }),
        ).rejects.toThrow("Attestation is not SLSA provenance");
    });

    it("rejects a bundle whose signature or signer fails verification", async () => {
        sigstore.verify.mockRejectedValueOnce(new Error("certificate identity error"));

        await expect(run(provenance([{ name: INSTALLER, sha256: DIGEST }]))).rejects.toThrow(
            "certificate identity error",
        );
        expect(sigstore.verify).toHaveBeenCalledTimes(1);
    });

    function refreshError(cause: unknown) {
        return new sigstore.TUFError({
            code: "TUF_REFRESH_METADATA_ERROR",
            message: "error refreshing TUF metadata",
            cause,
        });
    }

    function httpError(statusCode: number) {
        return Object.assign(new Error("Failed to download"), { statusCode });
    }

    it.each([
        ["a network failure", new TypeError("fetch failed")],
        ["a timeout", new DOMException("The operation timed out.", "TimeoutError")],
        ["a server error", httpError(503)],
        ["rate limiting", httpError(429)],
    ])("falls back to cached trust metadata on %s", async (_, cause) => {
        sigstore.verify.mockRejectedValueOnce(refreshError(cause));

        await run(provenance([{ name: INSTALLER, sha256: DIGEST }]));

        expect(sigstore.verify).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ tufForceCache: true }),
        );
    });

    it.each([
        [
            "metadata the mirror served but tuf-js rejected",
            refreshError(new Error("bad signature")),
        ],
        ["a missing metadata file", refreshError(httpError(404))],
        [
            "a cache initialization failure",
            new sigstore.TUFError({ code: "TUF_INIT_CACHE_ERROR", message: "cache error" }),
        ],
    ])("does not fall back to cached trust metadata on %s", async (_, error) => {
        sigstore.verify.mockRejectedValueOnce(error);

        await expect(run(provenance([{ name: INSTALLER, sha256: DIGEST }]))).rejects.toBe(error);
        expect(sigstore.verify).toHaveBeenCalledTimes(1);
    });

    it("refuses the update when neither fresh nor cached trust metadata is available", async () => {
        sigstore.verify
            .mockRejectedValueOnce(refreshError(new TypeError("fetch failed")))
            .mockRejectedValueOnce(
                new sigstore.TUFError({ code: "TUF_INIT_CACHE_ERROR", message: "no cache" }),
            );

        const rejection = run(provenance([{ name: INSTALLER, sha256: DIGEST }]));

        await expect(rejection).rejects.toBeInstanceOf(SigstoreTrustUnavailableError);
        // Both causes must survive in the message, which is all the logger keeps.
        await expect(rejection).rejects.toThrow(
            "Sigstore trust metadata is unavailable: error refreshing TUF metadata (fetch failed); cached metadata: no cache",
        );
    });

    it("builds the Windows bundle URL from the release tag", () => {
        expect(windowsAttestationBundleUrl("1.14.0")).toBe(
            "https://github.com/myparsleycat/kiosk-downloader/releases/download/v1.14.0/kiosk-downloader-1.14.0-windows.sigstore.json",
        );
    });
});
