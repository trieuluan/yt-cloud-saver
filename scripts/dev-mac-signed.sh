#!/usr/bin/env bash
set -euo pipefail

SCRIPT_NAME="$(basename "${BASH_SOURCE[0]}")"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST_PATH="$PROJECT_DIR/desktop/src-tauri/Cargo.toml"
BIN_NAME="yt-cloud-saver-desktop"

IDENTITY="${YTCS_DEV_SIGN_IDENTITY:-}"
IDENTIFIER="${YTCS_DEV_SIGN_IDENTIFIER:-com.louis.yt-cloud-saver}"
PROFILE="debug"
FEATURES=""
BUILD_ONLY=0
DRY_RUN=0
LIST_IDENTITIES=0
APP_ARGS=()

usage() {
  cat <<EOF
Usage: $SCRIPT_NAME [OPTIONS] [-- APP_ARGS...]

Opt-in macOS dev helper that builds yt-cloud-saver-desktop with cargo build,
signs the resulting Mach-O binary using an explicit code-signing identity,
verifies the signature, and launches the signed binary directly.

Never calls 'cargo run' (which could launch an ad-hoc/unsigned binary before
post-signing). Never auto-selects among multiple identities, never creates
certificates, and never modifies Keychain ACLs.

Options:
  --identity <NAME_OR_SHA1>  Explicit signing identity (or set YTCS_DEV_SIGN_IDENTITY).
                             Required for build/sign/run. Ad-hoc '-' is refused.
  --identifier <BUNDLE_ID>   Bundle identifier passed to codesign --identifier
                             (default: com.louis.yt-cloud-saver, or YTCS_DEV_SIGN_IDENTIFIER).
  --release                  Build the Cargo release profile instead of debug.
  --features <LIST>          Comma-separated Cargo features passed to cargo build.
  --build-only               Build, sign, and verify without launching the binary.
  --dry-run                  Print the commands without running cargo, codesign, or the app.
  --list-identities          Read-only: list valid local codesigning identities and exit.
  -h, --help                 Show this help message.

Why not plain 'cargo run'?
  Plain 'cargo run' produces a linker-signed ad-hoc binary whose macOS Designated
  Requirement is pinned to its changing CDHash. Any rebuild or relink changes
  the CDHash and can re-trigger Keychain password prompts. Running plain
  'cargo run' later will overwrite the signed binary back to ad-hoc.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --identity)
      [[ $# -ge 2 ]] || { echo "Error: --identity requires an argument." >&2; exit 2; }
      IDENTITY="$2"
      shift 2
      ;;
    --identifier)
      [[ $# -ge 2 ]] || { echo "Error: --identifier requires an argument." >&2; exit 2; }
      IDENTIFIER="$2"
      shift 2
      ;;
    --release)
      PROFILE="release"
      shift
      ;;
    --features)
      [[ $# -ge 2 ]] || { echo "Error: --features requires an argument." >&2; exit 2; }
      FEATURES="$2"
      shift 2
      ;;
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --list-identities)
      LIST_IDENTITIES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      APP_ARGS=("$@")
      break
      ;;
    *)
      echo "Error: Unknown option '$1'. Use --help for usage." >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: $SCRIPT_NAME is only supported on macOS (Darwin)." >&2
  exit 1
fi

if [[ "$LIST_IDENTITIES" -eq 1 ]]; then
  security find-identity -v -p codesigning
  exit 0
fi

if [[ -z "$IDENTITY" ]]; then
  echo "Error: No signing identity specified." >&2
  echo "Pass --identity <NAME_OR_SHA1> or set YTCS_DEV_SIGN_IDENTITY." >&2
  echo "Run '$SCRIPT_NAME --list-identities' to inspect available local identities." >&2
  exit 2
fi

if [[ "$IDENTITY" == "-" ]]; then
  echo "Error: Ad-hoc identity '-' is refused because its CDHash changes on every rebuild." >&2
  echo "Choose an explicit certificate identity via --identity or YTCS_DEV_SIGN_IDENTITY." >&2
  exit 2
fi

if [[ -z "$IDENTIFIER" ]]; then
  echo "Error: --identifier cannot be empty." >&2
  exit 2
fi

TARGET_ROOT="${CARGO_TARGET_DIR:-$PROJECT_DIR/desktop/src-tauri/target}"
BIN_PATH="$TARGET_ROOT/$PROFILE/$BIN_NAME"

CARGO_CMD=(cargo build --manifest-path "$MANIFEST_PATH")
if [[ "$PROFILE" == "release" ]]; then
  CARGO_CMD+=(--release)
fi
if [[ -n "$FEATURES" ]]; then
  CARGO_CMD+=(--features "$FEATURES")
fi

CODESIGN_CMD=(codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "$BIN_PATH")
VERIFY_CMD=(codesign --verify --strict "$BIN_PATH")

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would validate unique identity match via: security find-identity -v -p codesigning"
  printf '[dry-run] Build:  '
  printf '%q ' "${CARGO_CMD[@]}"
  printf '\n'
  printf '[dry-run] Sign:   '
  printf '%q ' "${CODESIGN_CMD[@]}"
  printf '\n'
  printf '[dry-run] Verify: '
  printf '%q ' "${VERIFY_CMD[@]}"
  printf '\n'
  if [[ "$BUILD_ONLY" -eq 0 ]]; then
    printf '[dry-run] Run:    '
    printf '%q ' "$BIN_PATH" ${APP_ARGS[@]+"${APP_ARGS[@]}"}
    printf '\n'
  else
    echo "[dry-run] Run:    skipped (--build-only)"
  fi
  exit 0
fi

IDENTITIES_OUTPUT="$(security find-identity -v -p codesigning)"
MATCH_COUNT="$(printf '%s\n' "$IDENTITIES_OUTPUT" | TARGET_ID="$IDENTITY" awk '
  {
    if (match($0, /^[[:space:]]*[0-9]+\)[[:space:]]+[0-9A-Fa-f]+[[:space:]]+".+"[[:space:]]*$/)) {
      line = $0
      sub(/^[[:space:]]*[0-9]+\)[[:space:]]+/, "", line)
      sha = substr(line, 1, 40)
      rest = substr(line, 41)
      if (length(sha) == 40 && rest ~ /^[[:space:]]+"/) {
        sub(/^[[:space:]]+"/, "", rest)
        sub(/"[[:space:]]*$/, "", rest)
        if (tolower(sha) == tolower(ENVIRON["TARGET_ID"]) || rest == ENVIRON["TARGET_ID"]) {
          count++
        }
      }
    }
  }
  END { print count + 0 }
')"

if [[ "$MATCH_COUNT" -eq 0 ]]; then
  echo "Error: Identity not found among valid local codesigning identities: $IDENTITY" >&2
  echo "Run '$SCRIPT_NAME --list-identities' to see valid identities." >&2
  exit 1
fi

if [[ "$MATCH_COUNT" -gt 1 ]]; then
  echo "Error: Identity '$IDENTITY' matched $MATCH_COUNT valid identities (ambiguous)." >&2
  echo "Specify the exact 40-character SHA-1 hash from '$SCRIPT_NAME --list-identities'." >&2
  exit 1
fi

echo "==> Building ($PROFILE) without running unsigned binary..."
"${CARGO_CMD[@]}"

if [[ ! -x "$BIN_PATH" ]]; then
  echo "Error: Built binary not found or not executable at: $BIN_PATH" >&2
  exit 1
fi

echo "==> Signing $BIN_PATH with identifier '$IDENTIFIER'..."
"${CODESIGN_CMD[@]}"

echo "==> Verifying code signature..."
"${VERIFY_CMD[@]}"

if [[ "$BUILD_ONLY" -eq 1 ]]; then
  echo "==> Done (--build-only): $BIN_PATH"
  exit 0
fi

echo "==> Launching signed binary..."
exec "$BIN_PATH" ${APP_ARGS[@]+"${APP_ARGS[@]}"}
