# Legal Privacy Shield v5 (`SubRosa`)

100% local-first legal PII firewall for Windows 11 (x64) and Chromium browsers (Chrome, Edge, Brave), combining a Rust 2024 Native Messaging host with an isolated Manifest V3 Side Panel extension.

## Security & Architectural Invariants

1. **100% Local-First**: Zero API keys, zero local LLMs, zero telemetry, zero outbound network calls (`connect-src 'none'` in extension CSP).
2. **Zero Localhost HTTP Ports**: All IPC uses persistent **Chrome Native Messaging** (4-byte little-endian `u32` length-prefixed UTF-8 JSON over stdin/stdout) with transparent `< 1 MB` `ChunkFrame` splitting/reassembly and push-based streaming progress events.
3. **Zero Host-DOM PII Injection**: Host tabs (`gemini.google.com`, `claude.ai`, `chatgpt.com`) remain 100% masked (`[[PERSON_1]]`, `[[ORG_1]]`, etc.). Live de-anonymization renders strictly inside an isolated `chrome.sidePanel` (`chrome-extension://` origin).
4. **Zero Auto-Send**: Prompts are never submitted automatically. Every insertion or copy requires an explicit click (`Insert Safe Text`, `Safe Copy`, `Sanitize Chat Box`).
5. **OS-Grade Encryption & Clipboard Hygiene**:
   - Full-database AES-256 **SQLCipher** vault (`data/vault.db`) keyed with a 256-bit secret sealed via Windows **DPAPI** (`CryptProtectData` -> `data/.vault_key.dpapi`).
   - Keyed HMAC-SHA256 deduplication hashes so plaintext PII is never indexed unencrypted.
   - `zeroize` wipes plaintext PII buffers and keys from RAM immediately on drop.
   - Native Windows `SafeCopy` sets `ExcludeClipboardContentFromMonitorProcessing` and `CanIncludeInClipboardHistory = 0` to block Windows 11 Clipboard History & Cloud Sync.

## Repository Layout

- `core/` â€” Rust 2024 Native Messaging host (`ipc/`, `crypto/`, `vault/`, `pii/`, `pdf/`, `host.rs`, `tests/`)
- `extension/` â€” Manifest V3 Vite + strict TypeScript extension (`background.ts`, `content.ts`, `adapters/`, `sidepanel/`, `tests/`)
- `scripts/setup.ps1` â€” Windows 11 setup (strict NTFS ACLs on `data/`, deterministic RSA-2048 Extension ID, `manifest.json` rendering, `HKCU` Native Messaging registration for Chrome, Edge, and Brave)
- `scripts/export_models.py` â€” Standalone INT8 ONNX exporter for `urchade/gliner_multi_pii-v1`
- `.github/workflows/ci.yml` â€” Windows CI (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test --all-targets`, plus extension `typecheck`, `vitest`, and `vite build`)

## Windows 11 Quickstart

```powershell
# 1. Build the Rust Native Messaging host
cargo build --release

# 2. Build the Manifest V3 extension
cd extension
npm ci
npm run build
cd ..

# 3. Lock down data/ ACLs, render extension/manifest.json, and register Native Messaging
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 4. (Optional) Export local INT8 GLiNER ONNX model
python .\scripts\export_models.py --output-dir models
```

Then open `chrome://extensions`, `edge://extensions`, or `brave://extensions`, enable **Developer mode**, and click **Load unpacked** pointing to the `extension/` directory.

## Running Automated Tests

```powershell
# Rust core (proptest framing/pipeline fuzzers, synthetic Indian legal fixtures, SQLCipher/DPAPI/Clipboard security tests)
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --all-targets

# Extension (IPC chunking/reconnect, Zero-Host-DOM-Leak jsdom tests, Live Mirror fuzzy restoration, Full/Compact handoff)
cd extension
npm run typecheck
npm test
```

## Credits & Author

- **Project Attribution:** Credited to **[Sterlites.com](https://sterlites.com)**
- **Repository Owner:** **[Rohit Dwivedi (RDx) (@Sterlites)](https://github.com/Sterlites)**

## License

Licensed under the MIT License — see [LICENSE](LICENSE) for details.
