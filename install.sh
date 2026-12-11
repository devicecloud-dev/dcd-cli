#!/usr/bin/env sh
# dcd installer for macOS and Linux.
#
# Usage:
#   curl -fsSL https://get.devicecloud.dev/install.sh | sh
#
# Env vars:
#   DCD_VERSION       Pin a specific version, e.g. for rollback (default: latest stable)
#   DCD_BETA          Set to any value to install the latest beta/prerelease (opt-in)
#   DCD_INSTALL_DIR   Override install location (default: $HOME/.dcd/bin)
#   DCD_DOWNLOAD_BASE Override the download host (default: https://get.devicecloud.dev)
#   DCD_REQUIRE_SIGNATURE
#                     Set to any value to refuse to install when the release
#                     signature can't be checked (no openssl, or a release from
#                     before releases were signed, pinned with DCD_VERSION)
#
# Every release since FIRST_SIGNED (below) carries SHA256SUMS.sig, a signature
# over its SHA256SUMS. When openssl is available, the installer checks it with
# the P-256 keys below before trusting any checksum in SHA256SUMS. A signature
# that doesn't verify always stops the install.
#
# The whole script is wrapped in main() and only invoked on the last line, so
# a truncated download (curl | sh executes as it streams) runs nothing at all.

set -eu

# The first release published with SHA256SUMS.sig. A release at or above it
# with no signature is refused. An older one installs with a warning, but only
# when DCD_VERSION pins it: the latest release on a channel always needs a
# signature. A prerelease of this version counts as older.
FIRST_SIGNED=5.17.0

# >>> release keys >>>
# P-256 public keys that sign releases: release-keys/*.pem in the dcd-cli
# repo (test/unit/release-signature.test.ts checks these match). A beta key may
# only sign a prerelease.
release_key_pem() {
  case "$1" in
    stable-p256-a) printf '%s\n' \
      '-----BEGIN PUBLIC KEY-----' \
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7Iv4hlBLgONlWN0yT2EdgndGG/+U' \
      'LTc9+6vTMugGeIFxCMzd4Da059Vu06I47NlruFeKaWAhj9R/66zVjs91Bg==' \
      '-----END PUBLIC KEY-----' ;;
    stable-p256-b) printf '%s\n' \
      '-----BEGIN PUBLIC KEY-----' \
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEV89JSdgJbq1LWLOpOA3p1whizFjd' \
      'RPaTiHKLd1im7oW8CXLSYRle46Mi6IpSjVeXrflQeXJpswWUFV60+275lQ==' \
      '-----END PUBLIC KEY-----' ;;
    beta-p256-a) printf '%s\n' \
      '-----BEGIN PUBLIC KEY-----' \
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE8O2oBUy5wLgDZCJvdH74Han/HE4N' \
      '5tWijNfL4kIoM3KEfpzGbcVo+i0/tdFF9Of7NdSzBKROdf1rBgAz8sB8UQ==' \
      '-----END PUBLIC KEY-----' ;;
    *) return 1 ;;
  esac
}

release_key_scope() {
  case "$1" in
    stable-p256-a | stable-p256-b) printf 'stable\n' ;;
    beta-p256-a) printf 'beta\n' ;;
    *) return 1 ;;
  esac
}
# <<< release keys <<<

# Colours are on only for a real terminal: not when output is piped or logged
# (CI), not when NO_COLOR is set (https://no-color.org), and not on a dumb
# terminal. stdout and stderr are checked separately, because either can be
# redirected on its own. With colours off every variable is empty, so the
# output is the same text with no escape codes.
setup_colors() {
  BOLD='' DIM='' GREEN='' YELLOW='' CYAN='' RESET=''
  ERR_RED='' ERR_YELLOW='' ERR_RESET=''
  if [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
    if [ -t 1 ]; then
      BOLD=$(printf '\033[1m')
      DIM=$(printf '\033[2m')
      GREEN=$(printf '\033[32m')
      YELLOW=$(printf '\033[33m')
      CYAN=$(printf '\033[36m')
      RESET=$(printf '\033[0m')
    fi
    if [ -t 2 ]; then
      ERR_RED=$(printf '\033[31m')
      ERR_YELLOW=$(printf '\033[33m')
      ERR_RESET=$(printf '\033[0m')
    fi
  fi
}

err() {
  printf '%s✗ error:%s %s\n' "$ERR_RED" "$ERR_RESET" "$1" >&2
  exit 1
}

info() {
  printf '%s\n' "$1"
}

# The same tree shape the CLI itself prints (see STYLE_GUIDE.md): a `⏺` heading
# for each stage, with `⎿` detail rows beneath it.
step() {
  printf '\n%s⏺%s %s%s%s\n' "$DIM" "$RESET" "$BOLD" "$1" "$RESET"
}

detail() {
  printf '  %s⎿%s %s\n' "$DIM" "$RESET" "$1"
}

# A second row under detail(), aligned with its text.
detail_more() {
  printf '    %s\n' "$1"
}

success() {
  printf '  %s✓%s %s\n' "$GREEN" "$RESET" "$1"
}

warn() {
  printf '%s!%s %s\n' "$YELLOW" "$RESET" "$1"
}

# Warnings about the download itself go to stderr, so a CI log that keeps only
# stderr (or pipes stdout away) still shows them.
warn_err() {
  printf '  %s!%s %s\n' "$ERR_YELLOW" "$ERR_RESET" "$1" >&2
}

banner() {
  printf '\n  %sdcd%s %s·%s DeviceCloud installer\n' "$BOLD$CYAN" "$RESET" "$DIM" "$RESET"
}

# Stable is the default channel and beta is strictly opt-in, so when no stable
# release exists yet (only prereleases published) we refuse to silently install a
# beta and instead point the user at the two explicit opt-ins. $DOWNLOAD_BASE is
# echoed so a custom host shows the right command.
no_stable_release_err() {
  printf '%s✗ error:%s No stable dcd release is available yet.\n' "$ERR_RED" "$ERR_RESET" >&2
  printf '  Install the latest beta:  curl -fsSL %s/install.sh | DCD_BETA=1 sh\n' "$DOWNLOAD_BASE" >&2
  printf '  Or pin a version:         curl -fsSL %s/install.sh | DCD_VERSION=5.0.0-beta.1 sh\n' "$DOWNLOAD_BASE" >&2
  exit 1
}

# A release version: 5.0.0 or 5.0.0-beta.1 (a leading v is fine). The case
# check comes first because grep matches line by line, so it would accept a
# value with a newline in it on its first line alone.
valid_version() {
  case "$1" in
    '' | *[!0-9A-Za-z.-]*) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
}

# Prints the SHA-256 of a file in lowercase hex.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Whether version $1 is at or above $2 (both X.Y.Z, $1 may have a prerelease
# part). A prerelease of $2 counts as below it. A part of $1 too long for the
# shell's integers counts as at or above, so that version needs a signature:
# shells disagree on such numbers (some fail the comparison, some wrap).
version_at_least() {
  vc_core=${1%%-*}
  if [ "$vc_core" = "$2" ] && [ "$vc_core" != "$1" ]; then
    return 1
  fi
  vc_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose
  set -- $vc_core $2
  IFS=$vc_ifs
  for vc_part in "$1" "$2" "$3"; do
    case "$vc_part" in
      ??????????*) return 0 ;;
    esac
  done
  if [ "$1" -ne "$4" ]; then [ "$1" -gt "$4" ]; return; fi
  if [ "$2" -ne "$5" ]; then [ "$2" -gt "$5" ]; return; fi
  [ "$3" -ge "$6" ]
}

# The signature could not be checked: refuse if DCD_REQUIRE_SIGNATURE is set,
# otherwise warn and carry on with the SHA-256 check alone.
signature_unchecked() {
  if [ -n "${DCD_REQUIRE_SIGNATURE:-}" ]; then
    err "Could not check the release signature: $1. Not installing, because DCD_REQUIRE_SIGNATURE is set."
  fi
  warn_err "Release signature not checked: $1. The SHA-256 checksum is still checked."
}

# Checks $work/sig (SHA256SUMS.sig, fetched with HTTP status $1) against
# $work/sums for $version. Exits through err() when the signature is present
# but wrong. Lines for other algorithms (the CLI also checks an ML-DSA-65
# signature) and for keys this script doesn't know are skipped.
check_release_signature() {
  if [ "$1" = 404 ]; then
    # Only a version the user pinned may come from before signing. The
    # manifest that names the latest version comes from the same host as the
    # release files, so it must not be able to choose an unsigned one.
    if [ "$channel" != pinned ] || version_at_least "$version" "$FIRST_SIGNED"; then
      err "Release $version has no SHA256SUMS.sig. It may still be publishing, so try again in a few minutes. If this persists, don't install it: report it to DeviceCloud support."
    fi
    signature_unchecked "release $version is older than signed releases ($FIRST_SIGNED)"
    return 0
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    signature_unchecked "openssl is not installed"
    return 0
  fi

  printf 'dcd-cli-release/v1\nversion=%s\nsha256sums=%s\n' \
    "$version" "$(sha256_of "$work/sums")" > "$work/message"

  sv_first=1
  sv_verified=''
  while IFS= read -r sv_line || [ -n "$sv_line" ]; do
    if [ "$sv_first" = 1 ]; then
      [ "$sv_line" = 'dcd-cli-release-signature/v1' ] \
        || err "SHA256SUMS.sig for $version is not a release signature file."
      sv_first=0
      continue
    fi
    # Only the characters the format allows, single spaces between fields:
    # this also keeps the unquoted split below free of glob characters.
    case "$sv_line" in
      '' | ' '* | *' ' | *'  '* | *[!A-Za-z0-9+/=\ -]*)
        err "SHA256SUMS.sig for $version has a malformed line." ;;
    esac
    # shellcheck disable=SC2086 # split the line into its three fields
    set -- $sv_line
    [ $# -eq 3 ] || err "SHA256SUMS.sig for $version has a malformed line."
    [ "$1" = ecdsa-p256-sha256 ] || continue
    sv_pem=$(release_key_pem "$2") || continue
    sv_scope=$(release_key_scope "$2")
    if [ "$sv_scope" = beta ]; then
      case "$version" in
        *-*) ;;
        *) err "SHA256SUMS.sig for $version is signed with beta key $2, which can't sign a stable release." ;;
      esac
    fi
    case "$3" in
      *[!A-Za-z0-9+/=]*) err "SHA256SUMS.sig for $version has an invalid signature." ;;
    esac
    printf '%s\n' "$sv_pem" > "$work/key.pem"
    printf '%s' "$3" | openssl base64 -d -A > "$work/sig.der" 2>/dev/null \
      || err "SHA256SUMS.sig for $version has an invalid signature."
    sv_size=$(wc -c < "$work/sig.der" | tr -d ' ')
    if [ "$sv_size" -lt 8 ] || [ "$sv_size" -gt 72 ]; then
      err "SHA256SUMS.sig for $version has an invalid signature."
    fi
    if ! openssl dgst -sha256 -verify "$work/key.pem" -signature "$work/sig.der" \
        "$work/message" >/dev/null 2>&1; then
      err "The signature from $2 does not match release $version. Don't install it: the release files may have been altered. Report it to DeviceCloud support."
    fi
    sv_verified="${sv_verified:+$sv_verified, }$2"
  done < "$work/sig"

  [ "$sv_first" = 0 ] || err "SHA256SUMS.sig for $version is empty."
  [ -n "$sv_verified" ] \
    || err "SHA256SUMS.sig for $version has no signature from a key this installer trusts. Download the latest installer and try again."
  success "Release signature verified ${DIM}(${sv_verified})${RESET}"
}

# Find a dcd on PATH other than the one we just installed — usually a leftover
# `npm install -g @devicecloud.dev/dcd` that can shadow this binary. Runs in a
# subshell so the temporary IFS change never leaks back to the caller.
find_conflicting_dcd() {
  (
    IFS=:
    for dir in $PATH; do
      [ -n "$dir" ] || continue
      if [ "$dir" != "$INSTALL_DIR" ] && [ -x "$dir/dcd" ]; then
        printf '%s\n' "$dir/dcd"
        exit 0
      fi
    done
    exit 1
  )
}

# Pick the shell rc file to persist PATH into, based on the login shell.
rc_file() {
  case "${SHELL:-}" in
    *zsh)
      printf '%s\n' "${ZDOTDIR:-$HOME}/.zshrc"
      ;;
    *bash)
      if [ -f "$HOME/.bashrc" ]; then
        printf '%s\n' "$HOME/.bashrc"
      else
        printf '%s\n' "$HOME/.bash_profile"
      fi
      ;;
    *)
      printf '%s\n' "$HOME/.profile"
      ;;
  esac
}

# Persist INSTALL_DIR onto PATH in the given rc file, idempotently. Anything a
# previous run wrote is stripped first — the current sentinel-delimited block,
# and the legacy bare "# dcd" marker with its export line — so re-running the
# installer never accumulates duplicate markers or export lines. Trailing blank
# lines are trimmed so the rc doesn't grow a gap on each run. Returns non-zero
# (leaving the rc untouched) if it can't be written.
persist_path() {
  rc="$1"
  begin='# >>> dcd installer >>>'
  end='# <<< dcd installer <<<'

  if [ ! -e "$rc" ]; then
    : >> "$rc" 2>/dev/null || return 1
  fi
  [ -w "$rc" ] || return 1

  cleaned=$(mktemp "${TMPDIR:-/tmp}/dcd-rc-XXXXXX") || return 1
  # Drop our managed block (between the sentinels) and any legacy lines we may
  # have written before, then trim trailing blanks. buf[] preserves order.
  awk -v dir="$INSTALL_DIR" -v b="$begin" -v e="$end" '
    $0 == b { skip = 1; next }
    $0 == e { skip = 0; next }
    skip    { next }
    $0 == "# dcd" { next }
    $0 == "export PATH=\"" dir ":$PATH\"" { next }
    { buf[++n] = $0 }
    END {
      while (n > 0 && buf[n] ~ /^[[:space:]]*$/) n--
      for (i = 1; i <= n; i++) print buf[i]
    }
  ' "$rc" > "$cleaned" || { rm -f "$cleaned"; return 1; }

  printf '\n%s\n%s\n%s\n' "$begin" "$path_line" "$end" >> "$cleaned" \
    || { rm -f "$cleaned"; return 1; }

  # Truncate-and-rewrite so the rc keeps its original inode and permissions.
  cat "$cleaned" > "$rc" || { rm -f "$cleaned"; return 1; }
  rm -f "$cleaned"
}

main() {
  setup_colors
  DOWNLOAD_BASE="${DCD_DOWNLOAD_BASE:-https://get.devicecloud.dev}"
  INSTALL_DIR="${DCD_INSTALL_DIR:-$HOME/.dcd/bin}"

  banner

  # --- detect platform ---
  os=$(uname -s)
  case "$os" in
    Darwin) os_id=darwin ;;
    Linux)  os_id=linux ;;
    *)      err "Unsupported OS: $os. Try the Windows installer (install.ps1)." ;;
  esac

  arch=$(uname -m)
  case "$arch" in
    arm64|aarch64) arch_id=arm64 ;;
    x86_64|amd64)  arch_id=x64 ;;
    *)             err "Unsupported architecture: $arch" ;;
  esac

  asset="dcd-${os_id}-${arch_id}"

  # --- resolve version ---
  # Precedence: explicit DCD_VERSION pin > DCD_BETA opt-in > latest stable.
  step "Resolving version"
  channel=pinned
  if [ -n "${DCD_VERSION:-}" ]; then
    version="$DCD_VERSION"
    detail "${CYAN}${version}${RESET} ${DIM}(pinned by DCD_VERSION)${RESET}"
  else
    if [ -n "${DCD_BETA:-}" ]; then
      channel=beta
      manifest_url="$DOWNLOAD_BASE/latest.json?channel=beta"
    else
      channel=stable
      manifest_url="$DOWNLOAD_BASE/latest.json"
    fi

    # Fetch the manifest separately from parsing so we can tell a transient
    # network/proxy failure (curl -f returns non-zero → empty $manifest) apart
    # from a channel that simply has no release yet (HTTP 200 with
    # "version": null → $manifest non-empty but $version empty).
    manifest=$(curl -fsSL "$manifest_url") || manifest=""
    [ -z "$manifest" ] && err "Could not reach $manifest_url"
    # /latest.json returns { "version": "5.1.0", ... }; a null version is unquoted
    # and so won't match this quoted-string pattern.
    version=$(
      printf '%s' "$manifest" \
        | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
        | head -n1
    )
    if [ -z "$version" ]; then
      if [ "$channel" = stable ]; then
        no_stable_release_err
      else
        err "No beta release is available yet from $manifest_url"
      fi
    fi
    detail "${CYAN}${version}${RESET} ${DIM}(latest ${channel})${RESET}"
  fi

  # Only a release version goes into the download URLs below. The signed
  # message names it without the v, so drop one here.
  valid_version "$version" \
    || err "Invalid version '$version'. Use a release version such as 5.0.0 or 5.0.0-beta.1."
  version=${version#v}

  # Stable is never a prerelease. latest.json goes by GitHub's prerelease flag,
  # so don't let a mislabelled beta through as stable.
  if [ "$channel" = stable ]; then
    case "$version" in
      *-*) err "The stable channel returned prerelease $version. Not installing it." ;;
    esac
  fi

  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 \
    || err "Need sha256sum or shasum to verify download"

  url="$DOWNLOAD_BASE/download/${version}/${asset}"
  sums_url="$DOWNLOAD_BASE/download/${version}/SHA256SUMS"
  sig_url="$DOWNLOAD_BASE/download/${version}/SHA256SUMS.sig"

  step "Downloading dcd ${version} ${DIM}(${os_id}-${arch_id})${RESET}"
  detail "${DIM}from${RESET}  $url"
  detail_more "${DIM}to${RESET}    $INSTALL_DIR/dcd"

  # Everything is downloaded into one private directory, removed on exit.
  mkdir -p "$INSTALL_DIR"
  work=$(mktemp -d "${TMPDIR:-/tmp}/dcd-XXXXXX")
  trap 'rm -rf "$work"' EXIT

  # --- release signature ---
  # Checked before any checksum in SHA256SUMS is trusted.
  curl -fsSL "$sums_url" -o "$work/sums" \
    || err "Could not fetch checksums: $sums_url (if the release was just published, try again in a few minutes)"
  sig_status=$(curl -sSL -o "$work/sig" -w '%{http_code}' "$sig_url") || sig_status=000
  case "$sig_status" in
    200 | 404) ;;
    *) err "Could not fetch the release signature: $sig_url (HTTP $sig_status)" ;;
  esac
  check_release_signature "$sig_status"

  # --- download ---
  curl -fSL --progress-bar "$url" -o "$work/dcd" \
    || err "Download failed: $url"
  success "Downloaded"

  # --- verify checksum ---
  expected=$(grep -F "  ${asset}" "$work/sums" | awk '{print $1}' | head -n1)
  [ -z "$expected" ] && err "SHA256SUMS has no entry for $asset"
  actual=$(sha256_of "$work/dcd")
  if [ "$expected" != "$actual" ]; then
    err "Checksum mismatch for $asset: expected $expected, got $actual"
  fi
  success "Checksum verified ${DIM}(SHA-256)${RESET}"

  # --- install ---
  chmod +x "$work/dcd"
  mv "$work/dcd" "$INSTALL_DIR/dcd"

  # --- PATH setup ---
  path_line="export PATH=\"$INSTALL_DIR:\$PATH\""
  case ":$PATH:" in
    *":$INSTALL_DIR:"*) on_path=1 ;;
    *)                  on_path=0 ;;
  esac

  success "Installed to $INSTALL_DIR/dcd"

  # Work out the PATH outcome now, but print it in the "next steps" block
  # below, so the install log above stays a plain record of what happened.
  path_state=on_path
  if [ "$on_path" -eq 0 ]; then
    rc=$(rc_file)
    if persist_path "$rc"; then
      path_state=persisted
    else
      path_state=manual
    fi
  fi

  # --- warn about a conflicting (shadowing) install ---
  if conflict=$(find_conflicting_dcd); then
    info ""
    warn "Another dcd is already on your PATH:"
    info "    $conflict"
    info "  This is usually a previous 'npm install -g @devicecloud.dev/dcd', which"
    info "  can shadow this binary depending on PATH order. Remove it with:"
    info "    ${CYAN}npm uninstall -g @devicecloud.dev/dcd${RESET}"
  fi

  # --- next steps ---
  info ""
  info "  ${GREEN}${BOLD}dcd ${version} is installed.${RESET}"
  info ""
  case "$path_state" in
    persisted)
      info "  Added $INSTALL_DIR to your PATH in ${BOLD}$rc${RESET}."
      info "  Restart your shell, or run:"
      info "    ${CYAN}$path_line${RESET}"
      info ""
      ;;
    manual)
      info "  $INSTALL_DIR is not on your PATH. Add this to your shell rc:"
      info "    ${CYAN}$path_line${RESET}"
      info ""
      ;;
  esac
  info "  Get started:"
  info "    ${CYAN}dcd login${RESET}          ${DIM}sign in to DeviceCloud${RESET}"
  info "    ${CYAN}dcd mcp install${RESET}    ${DIM}connect an AI agent (Claude, Cursor, VS Code)${RESET}"
  info "    ${CYAN}dcd --help${RESET}         ${DIM}see every command${RESET}"
  info ""
  # Desktop apps don't read the shell rc that puts dcd on PATH, so an MCP
  # config written by hand needs the full path (dcd mcp install uses it).
  info "  ${DIM}In an MCP config file, start dcd by its full path: $INSTALL_DIR/dcd${RESET}"
  info ""
}

main "$@"
