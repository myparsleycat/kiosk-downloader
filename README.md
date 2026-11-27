# Kiosk Downloader

[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fmyparsleycat%2Fkiosk-downloader.svg?type=shield)](https://app.fossa.com/projects/git%2Bgithub.com%2Fmyparsleycat%2Fkiosk-downloader?ref=badge_shield)

## Verifying downloads

Release binaries are built by the `Release` GitHub Actions workflow on `main`, which signs SLSA build provenance for them. Each release ships the Sigstore bundles (`kiosk-downloader-<version>-windows.sigstore.json`, `kiosk-downloader-<version>-mac.sigstore.json`, `kioex-<version>.sigstore.json` for the browser extension), and the Windows in-app updater installs only an installer that this provenance attests.

To verify a download yourself with the [GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify kiosk-downloader-<version>-setup.exe \
    --repo myparsleycat/kiosk-downloader \
    --signer-workflow myparsleycat/kiosk-downloader/.github/workflows/release.yml \
    --source-ref refs/heads/main \
    --deny-self-hosted-runners
```

## License

[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fmyparsleycat%2Fkiosk-downloader.svg?type=large)](https://app.fossa.com/projects/git%2Bgithub.com%2Fmyparsleycat%2Fkiosk-downloader?ref=badge_large)
