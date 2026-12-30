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
| **Apple Development** certificate | Local Xcode / `dev-mac-signed.sh` testing on your own Mac(s). | Also signs CI releases (section 3): keeps Keychain access across updates, does **not** satisfy Gatekeeper. |
| **Developer ID Application** + **Apple Notarization** | Apple Developer Program identity for distributing macOS `.app`/`.dmg` outside the Mac App Store. Allows Gatekeeper acceptance without `xattr -cr` and keeps a stable Designated Requirement across app updates. | **Yes**, for Gatekeeper-clean public `.dmg` releases (not used yet). |
| **Tauri Updater Key** (`TAURI_SIGNING_PRIVATE_KEY`) | Signs updater payloads (`latest.json`) in `.github/workflows/release.yml`. | Separate from Apple code signing; already used by Tauri updater. |

### CI Release Signing (Apple Development, not notarized)

`.github/workflows/release.yml` signs the macOS `.app` (and the updater `.app.tar.gz`) with an **Apple Development** certificate, team `DE77S2J3G4`, hardened runtime off. The job fails, leaving the release as a draft, if the signature is wrong.

Secrets (**Settings → Secrets and variables → Actions**); both required, the workflow stops before creating a release without them:

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | `base64 -i cert.p12` of **exactly one** valid certificate + private key (Keychain Access → My Certificates → export; skip expired or other people's certificates) |
| `APPLE_CERTIFICATE_PASSWORD` | Non-empty password chosen at export |

`TAURI_SIGNING_PRIVATE_KEY` (updater signature) is separate and unchanged. Never share the `.p12` or its password in chat; delete the local `.p12` after setting the secret.

**Dry run:** Actions → Release Desktop & Extension → *Run workflow* on a **branch** (not a tag). Builds and verifies macOS only; no release, tag or `latest.json`.

**Limits:**
- Not notarized: a downloaded `.dmg` still needs `xattr -cr`; Gatekeeper still blocks it on other Macs.
- The first update from an ad-hoc build still prompts for Keychain access (enter password, **Always Allow**).

**Certificate expires 2027-11-04.** Before then: create a new Apple Development certificate in Xcode (Settings → Accounts → Manage Certificates), export it, replace both secrets, do a dry run, then release. If the team ID changes, update it in the workflow check; users get one more Keychain prompt. The printed requirement names the certificate common name, so a changed name can also prompt once.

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
