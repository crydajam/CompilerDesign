#!/bin/sh
# Runs Strata without installing it, on Linux, macOS and WSL.
#
#   sh run.sh                              the terminal app
#   sh run.sh run examples/tour.strata     any other command of bin/strata.js
#
# It uses the Node.js you have if it is new enough. If not, it downloads the
# official one, checks it, and unpacks a single file. Everything goes into one
# private temporary folder that is deleted on exit. It uses no package manager
# and no administrator rights, and changes no settings.
#
# STRATA_REF=branch        run the source of a branch instead of a release
# STRATA_RUNTIME=portable  ignore the installed Node.js

REPO=crydajam/CompilerDesign
REF=${STRATA_REF:-main}
# tools/release.js fills these in. A released launcher runs exactly one version.
RELEASE=''
RELEASE_URL=''
RELEASE_SUM=''
NODE_DIST=https://nodejs.org/dist
NEED=22

say() { printf '%s\n' "$*" >&2; }
die() { say "strata: $*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

fetch() { # url file
  if have curl; then curl -fsSL --retry 2 -o "$2" "$1"
  elif have wget; then wget -q -O "$2" "$1"
  else die "curl or wget is needed to download"; fi
}
sha256() {
  if have sha256sum; then sha256sum "$1"; elif have shasum; then shasum -a 256 "$1"
  elif have openssl; then openssl dgst -sha256 -r "$1"; else die "no tool to check downloads (sha256sum, shasum or openssl)"; fi | cut -d ' ' -f 1
}

# The only place that deletes a folder. It accepts nothing but a real folder of
# ours: named strata.XXXXXXXX, not a link, and marked with the file we put in it.
wipe() {
  case ${1:?} in */strata.????????) ;; *) return 1 ;; esac
  [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] && [ -f "$1/strata.pid" ] || return 1
  rm -rf -- "${1:?}"
}
cleanup() { if [ -n "$OURS" ]; then wipe "$OURS"; OURS=; fi; }

# A folder that is only ours, on a disk that allows programs to run.
make_folder() {
  for base in "${TMPDIR:-/tmp}" /tmp /var/tmp "${XDG_RUNTIME_DIR:-/tmp}"; do
    OURS=$(mktemp -d "${base%/}/strata.XXXXXXXX" 2>/dev/null) || continue
    echo $$ > "$OURS/strata.pid"
    printf '#!/bin/sh\nexit 0\n' > "$OURS/try" && chmod +x "$OURS/try" && "$OURS/try" 2>/dev/null && return
    cleanup
  done
  OURS=
  die "no temporary folder allows programs to run; set TMPDIR to one that does"
}
# Folders left by a run that was killed before it could clean up.
sweep() {
  for base in "${TMPDIR:-/tmp}" /tmp /var/tmp "${XDG_RUNTIME_DIR:-/tmp}"; do
    for old in "${base%/}"/strata.????????; do
      owner=$(cat "$old/strata.pid" 2>/dev/null)
      case $owner in '' | *[!0-9]*) continue ;; esac # leave it if anything is odd
      kill -0 "$owner" 2>/dev/null || wipe "$old"
    done
  done
}

new_enough() { [ "$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge "$NEED" ] 2>/dev/null; }

get_node() {
  line=24
  case $(uname -s) in Linux) os=linux ;; Darwin) os=darwin ;; *) die "there is no portable Node.js for $(uname -s); install Node.js $NEED or newer" ;; esac
  case $(uname -m) in
    x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; ppc64le) arch=ppc64le ;; s390x) arch=s390x ;;
    armv7l) arch=armv7l line=22 ;; *) die "there is no portable Node.js for $(uname -m); install Node.js $NEED or newer" ;;
  esac
  libc=
  if [ $os = linux ]; then for f in /lib/ld-musl-*; do [ -e "$f" ] && libc=-musl; done; fi
  pack=gz flag=z size=55
  if have xz || [ $os = darwin ]; then pack=xz flag=J size=30; fi # tar on macOS reads xz itself
  fetch "$NODE_DIST/latest-v$line.x/SHASUMS256.txt" "$OURS/sums" || die "cannot reach nodejs.org"
  entry=$(grep -E "node-v[0-9.]+-$os-$arch$libc\.tar\.$pack\$" "$OURS/sums") || die "there is no portable Node.js for $os $arch$libc; install Node.js $NEED or newer"
  want=${entry%% *} file=${entry##* }
  name=${file%.tar.*}
  say "strata: no Node.js $NEED or newer here, so fetching $name for this run (about $size MB)"
  fetch "$NODE_DIST/latest-v$line.x/$file" "$OURS/node.tar" || die "the Node.js download failed"
  [ "$(sha256 "$OURS/node.tar")" = "$want" ] || die "the Node.js download does not match its checksum"
  # Only the program itself: no npm, headers or manuals.
  tar -x -$flag -f "$OURS/node.tar" -C "$OURS" "$name/bin/node" || die "cannot unpack Node.js"
  rm -f -- "${OURS:?}/node.tar"
  NODE=$OURS/$name/bin/node
  "$NODE" --version >/dev/null 2>&1 || {
    [ -z "$libc" ] || die "the portable Node.js needs the C++ library: run 'apk add libstdc++' and try again"
    die "the portable Node.js does not run on this system; install Node.js $NEED or newer"
  }
}

get_release() {
  APP=$OURS/strata.mjs
  if ! fetch "$RELEASE_URL" "$APP" 2>/dev/null; then
    # A private repository answers "not found". The GitHub CLI knows who you are.
    { have gh && gh release download "$RELEASE" -R "$REPO" -p strata.mjs -O "$APP" --clobber 2>/dev/null; } ||
      die "cannot download Strata $RELEASE. If $REPO is private, install the GitHub CLI and run 'gh auth login'"
  fi
  [ "$(sha256 "$APP")" = "$RELEASE_SUM" ] || die "the Strata download does not match its checksum"
}
get_source() {
  if ! fetch "https://codeload.github.com/$REPO/tar.gz/$REF" "$OURS/src.tar" 2>/dev/null; then
    # A private repository answers "not found". The GitHub CLI knows who you are.
    { have gh && gh api "repos/$REPO/tarball/$REF" > "$OURS/src.tar" 2>/dev/null; } ||
      die "cannot download $REPO ($REF). If it is private, install the GitHub CLI and run 'gh auth login'"
  fi
  mkdir "$OURS/app" && tar -x -z -f "$OURS/src.tar" -C "$OURS/app" || die "cannot unpack Strata"
  for d in "$OURS"/app/*/; do APP=${d}bin/strata.js; done
}

# Everything is in a function, so a download cut short runs nothing.
main() {
  OURS= APP= NODE=
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  umask 077
  sweep

  case $0 in *run.sh) here=$(cd "$(dirname "$0")" && pwd); [ -f "$here/bin/strata.js" ] && APP=$here/bin/strata.js ;; esac
  if [ "$STRATA_RUNTIME" != portable ] && have node && new_enough node; then NODE=$(command -v node); fi
  if [ -z "$APP" ] || [ -z "$NODE" ]; then make_folder; fi
  if [ -n "$NODE" ]; then STRATA_NOTE="Running on the Node.js you have installed."
  else get_node; STRATA_NOTE="Running on a portable Node.js."; fi
  if [ -z "$APP" ]; then
    if [ -n "$RELEASE" ] && [ -z "$STRATA_REF" ]; then get_release; STRATA_NOTE="Strata $RELEASE. $STRATA_NOTE"; else get_source; fi
  fi
  if [ -n "$OURS" ]; then STRATA_NOTE="$STRATA_NOTE Everything downloaded is in $OURS, which is deleted when you quit."; else STRATA_NOTE="$STRATA_NOTE Nothing was downloaded."; fi
  export STRATA_NOTE

  if [ $# -eq 0 ]; then set -- tui; fi
  # With `curl ... | sh` the script itself is on standard input, so read keys from the terminal.
  if [ "$1" = tui ] && [ ! -t 0 ]; then
    (: < /dev/tty) 2>/dev/null || die "the terminal app needs a terminal"
    "$NODE" "$APP" "$@" < /dev/tty
  else "$NODE" "$APP" "$@"; fi
  exit $?
}
main "$@"
