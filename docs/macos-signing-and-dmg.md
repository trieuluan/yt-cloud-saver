# macOS Code Signing, Keychain Behavior, and GitHub DMG Distribution

## 1. Why plain `cargo run` can repeatedly prompt for Keychain access

- Plain `cargo run` produces a bare Mach-O debug binary (`desktop/src-tauri/target/debug/yt-cloud-saver-desktop`) with a linker-signed **ad-hoc** signature (`Signature=adhoc`, `TeamIdentifier=not set`).
- An ad-hoc binary's macOS Designated Requirement is pinned to its `CDHash` (content hash). Any code edit, relink, or rebuild in another worktree changes the `CDHash`, so the existing ACL entry for Keychain service `com.louis.yt-cloud-saver` no longer matches and macOS SecurityAgent prompts again.
- The desktop app also caches read secrets in process RAM (`desktop/src-tauri/src/secrets.rs`) and skips unnecessary `migrate_secrets` Keychain lookups (`desktop/src-tauri/src/config.rs`) so periodic UI polling does not re-read the Keychain every 2 seconds.

## 2. Opt-in macOS Dev Signed Workflow (`scripts/dev-mac-signed.sh`)

To test or develop on macOS with a stable local code-signing identity instead of ad-hoc signing:

1. **Inspect available local identities (read-only):**
   ```bash
   ./scripts/dev-mac-signed.sh --list-identities
   ```
2. **Build, sign, verify, and run using an explicit identity:**
   ```bash
   YTCS_DEV_SIGN_IDENTITY="<EXACT_IDENTITY_NAME_OR_SHA1>" ./scripts/dev-mac-signed.sh
   ```
   Or pass `--identity "<EXACT_IDENTITY_NAME_OR_SHA1>"` (and `--dry-run` to preview commands without building or signing, or `--build-only` to stop after `codesign --verify --strict`).

**Important rules & caveats:**
- The script builds with `cargo build` first, signs the binary with `--identifier com.louis.yt-cloud-saver`, verifies the signature, and then launches the signed binary directly — it **never** calls `cargo run` (which would launch an ad-hoc binary before signing).
- If you later run plain `cargo run` after modifying code, Cargo can rebuild and overwrite the debug binary back to an ad-hoc (`cdhash`) signature.
- The script is strictly opt-in: it never auto-selects among multiple identities, never creates certificates, never modifies Keychain ACLs/trust settings, and never touches `/Applications/YT Cloud Saver.app`.
- For automated/headless dev with **disposable test keys only**, `secrets.rs` also respects `YTCS_API_KEY_<PROVIDER>` and `YTCS_WHISPER_CLOUD_API_KEY` env overrides (do not export real production secrets to plaintext files or shell profiles).

## 3. Future GitHub Releases `.dmg` Distribution (No Mac App Store)

YT Cloud Saver is distributed as a `.dmg` on **GitHub Releases**, **not** through the Mac App Store. Mac App Store enrollment/review is **not** required for GitHub `.dmg` distribution.

Keep the three signing concepts separate:

| Mechanism | Purpose | Required for public GitHub `.dmg`? |
|---|---|---|
| **Apple Development** certificate | Local Xcode / `dev-mac-signed.sh` testing on your own Mac(s). | **No** — cannot substitute for public end-user distribution. |
| **Developer ID Application** + **Apple Notarization** | Apple Developer Program identity for distributing macOS `.app`/`.dmg` outside the Mac App Store. Allows Gatekeeper acceptance without `xattr -cr` and keeps a stable Designated Requirement across app updates. | **Yes**, for Gatekeeper-clean public `.dmg` releases and stable Keychain ACLs across updates. |
| **Tauri Updater Key** (`TAURI_SIGNING_PRIVATE_KEY`) | Signs updater payloads (`latest.json`) in `.github/workflows/release.yml`. | Separate from Apple code signing; already used by Tauri updater. |

### CI Release Status (Not Configured Yet)

- `.github/workflows/release.yml` currently builds `macos-latest` via `tauri-apps/tauri-action@v0` with only `GITHUB_TOKEN` and `TAURI_SIGNING_PRIVATE_KEY` (no Apple signing or notarization credentials are configured yet).
- When you are ready to ship signed and notarized `.dmg` builds on GitHub Releases, configure the following secrets directly in **GitHub Repository → Settings → Secrets and variables → Actions** and wire them into the `macos-latest` `env:` block in `.github/workflows/release.yml`:

| Category | Secret / Env Name | Purpose |
|---|---|---|
| **Apple Code Signing** *(Developer ID Application — NOT Apple Development)* | `APPLE_CERTIFICATE` | Base64-encoded `.p12` export of your **Developer ID Application** certificate + private key |
| **Apple Code Signing** | `APPLE_CERTIFICATE_PASSWORD` | Password used when exporting the `.p12` certificate |
| **Apple Code Signing** | `APPLE_SIGNING_IDENTITY` | Exact certificate identity string (e.g. `Developer ID Application: <Name> (<TEAM_ID>)`) |
| **Apple Notarization (Option A — API Key, recommended)** | `APPLE_API_KEY` | App Store Connect API Key ID |
| **Apple Notarization (Option A)** | `APPLE_API_ISSUER` | App Store Connect Issuer ID (UUID) |
| **Apple Notarization (Option A)** | `APPLE_API_KEY_PATH` | Path on runner to `.p8` private key file materialized from a GitHub secret |
| **Apple Notarization (Option B — Apple ID)** | `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Apple ID email, app-specific password (not main Apple password), and 10-character Team ID |
| **Existing Release Secrets (already wired)** | `GITHUB_TOKEN` | Creates draft release and uploads release assets |
| **Existing Updater Secret (already wired)** | `TAURI_SIGNING_PRIVATE_KEY` *(optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`)* | Signs Tauri updater artifacts matching `plugins.updater.pubkey` in `desktop/src-tauri/tauri.conf.json`; **separate** from Apple code signing and notarization |

- Never share private keys, `.p12` passwords, `.p8` keys, or app-specific passwords in chat.

## 4. What to Expect from macOS Keychain Prompts

Even with a stable signing identity and RAM secret cache, macOS Keychain is controlled by the OS; **no implementation can guarantee "only one prompt under all conditions"**:

- **Initial permission prompt:** Expect a prompt the first time a newly signed identity accesses an existing `com.louis.yt-cloud-saver` Keychain item (for example, if the item's ACL currently only trusts a prior ad-hoc build or `/Applications/YT Cloud Saver.app`).
- **Re-opening the same unchanged binary:** Generally does not re-prompt once **Always Allow** has been granted for that identity and `login.keychain-db` remains unlocked.
- **Rebuilding or updating with the same identity:** Preserves the certificate-based Designated Requirement (with `--identifier com.louis.yt-cloud-saver`) instead of changing `cdhash`, avoiding the ad-hoc rebuild ACL mismatch.
- **When macOS can still prompt:**
  - Your Keychain is locked (sleep, logout, manual lock, or auto-lock policy).
  - **Always Allow** was not saved (e.g., **Allow** once or **Deny** was clicked, or prompt was dismissed).
  - The Keychain item ACL belongs to a different identity/signature.
  - macOS security policy forces re-authentication.
