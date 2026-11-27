import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

import { escapeRegExp } from "es-toolkit";
import { type Bundle, TUFError, type VerifyOptions, verify } from "sigstore";
import z from "zod";

import { isNetworkError } from "../lib/http";

const RELEASES_DOWNLOAD_URL = "https://github.com/myparsleycat/kiosk-downloader/releases/download";
const RELEASE_SIGNER =
    "https://github.com/myparsleycat/kiosk-downloader/.github/workflows/release.yml@refs/heads/main";
const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
const RUNNER_ENVIRONMENT_OID = "1.3.6.1.4.1.57264.1.11";

const signerPolicy = {
    certificateIssuer: "https://token.actions.githubusercontent.com",
    // sigstore-js matches the SAN as a regular expression, so it must be escaped and anchored.
    certificateIdentityURI: `^${escapeRegExp(RELEASE_SIGNER)}$`,
    // sigstore-js compares raw extension bytes, and Fulcio stores this extension as a DER
    // UTF8String (tag 0x0c, length 13) rather than the bare string.
    certificateOIDs: { [RUNNER_ENVIRONMENT_OID]: "\u000c\u000dgithub-hosted" },
    tlogThreshold: 1,
    ctLogThreshold: 1,
} satisfies VerifyOptions;

const dsseBundleSchema = z.object({ dsseEnvelope: z.object({ payload: z.string() }) });

const statementSchema = z.object({
    predicateType: z.string(),
    subject: z.array(
        z.object({
            name: z.string(),
            digest: z.record(z.string(), z.string()),
        }),
    ),
});

export function windowsAttestationBundleUrl(version: string) {
    return `${RELEASES_DOWNLOAD_URL}/v${encodeURIComponent(version)}/kiosk-downloader-${encodeURIComponent(version)}-windows.sigstore.json`;
}

// electron-builder names the installer after the version, so requiring this subject name also
// rejects an older attested build republished under a newer version.
export function windowsInstallerName(version: string) {
    return `kiosk-downloader-${version}-setup.exe`;
}

export async function verifyUpdateProvenance(input: {
    bundleJSON: string;
    file: string;
    subjectName: string;
    tufCachePath: string;
}): Promise<void> {
    const bundle = JSON.parse(input.bundleJSON.trim()) as Bundle;
    await verifySigner(bundle, input.tufCachePath);

    // sigstore-js verifies the DSSE signature but not that the statement names this artifact.
    const statement = statementSchema.parse(
        JSON.parse(
            Buffer.from(dsseBundleSchema.parse(bundle).dsseEnvelope.payload, "base64").toString(
                "utf8",
            ),
        ),
    );
    if (statement.predicateType !== SLSA_PROVENANCE_V1) {
        throw new Error(`Attestation is not SLSA provenance: ${statement.predicateType}`);
    }
    const digest = await sha256File(input.file);
    const attested = statement.subject.some(
        (subject) => subject.name === input.subjectName && subject.digest.sha256 === digest,
    );
    if (!attested) {
        throw new Error(`Attestation does not cover ${input.subjectName} with sha256 ${digest}`);
    }
}

async function verifySigner(bundle: Bundle, tufCachePath: string) {
    try {
        await verify(bundle, { ...signerPolicy, tufCachePath });
    } catch (error) {
        if (!(error instanceof TUFError) || !sigstoreMirrorUnavailable(error)) {
            throw error;
        }
        // Previously fetched trust metadata still verifies signatures while the Sigstore TUF
        // mirror is unreachable; without a cache this retry fails too and the update is refused.
        // Metadata the mirror served but tuf-js rejected must not fall back to the cache.
        try {
            await verify(bundle, { ...signerPolicy, tufCachePath, tufForceCache: true });
        } catch (retryError) {
            throw new SigstoreTrustUnavailableError(error, retryError);
        }
    }
}

// Callers treat this as transient: the signature was never checked, so a later retry may pass.
export class SigstoreTrustUnavailableError extends AggregateError {
    public constructor(refreshError: TUFError, cacheError: unknown) {
        // The logger keeps only message and stack, so both causes go into the message.
        super(
            [refreshError, cacheError],
            `Sigstore trust metadata is unavailable: ${describeError(refreshError)}; cached metadata: ${describeError(cacheError)}`,
        );
        this.name = "SigstoreTrustUnavailableError";
    }
}

function describeError(error: unknown) {
    if (!(error instanceof Error)) {
        return String(error);
    }
    const cause: unknown = error.cause;
    return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
}

const MIRROR_UNAVAILABLE_STATUSES = new Set([403, 407, 408, 429]);

function sigstoreMirrorUnavailable(error: TUFError) {
    if (error.code !== "TUF_REFRESH_METADATA_ERROR") {
        return false;
    }
    const cause: unknown = error.cause;
    if (isNetworkError(cause) || (cause instanceof Error && cause.name === "TimeoutError")) {
        return true;
    }
    // tuf-js reports HTTP failures as DownloadHTTPError, which it does not export by name.
    if (!(cause instanceof Error) || !("statusCode" in cause)) {
        return false;
    }
    const status = cause.statusCode;
    return typeof status === "number" && (status >= 500 || MIRROR_UNAVAILABLE_STATUSES.has(status));
}

async function sha256File(file: string) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) {
        hash.update(chunk);
    }
    return hash.digest("hex");
}
