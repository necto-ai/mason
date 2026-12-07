#!/usr/bin/env bash
# Offline, one-time import of a trusted v0.2 home. Use a disposable archive, not a sync job.
set -euo pipefail
umask 077
usage() {
  printf '%s\n' 'Usage: move-v02-memory.sh pack <home> <absolute-new-archive> [--event-filter]' \
    '       move-v02-memory.sh install <workspace> <absolute-trusted-archive>' >&2
  exit 2
}
[[ $# -ge 3 && $3 == /* ]] || usage
archive=$3
case $1 in
  pack)
    [[ $# == 3 || ( $# == 4 && $4 == --event-filter ) ]] || usage
    cd -- "$2/agent"
    candidates=(profile.md skills log)
    if [[ $# == 4 ]]; then candidates+=(event-filter.txt); fi
    files=()
    for path in "${candidates[@]}"; do
      if [[ -e $path || -L $path ]]; then files+=("$path"); fi
    done
    if (( ${#files[@]} )); then
      unsafe=$(find "${files[@]}" \( ! -type d ! -type f -o -type f -links +1 \) -print -quit)
      [[ -z $unsafe ]] || { printf '%s\n' 'Refusing links or special files in the old memory.' >&2; exit 1; }
    fi
    (set -o noclobber; tar -cf - --files-from /dev/null -- "${files[@]}" > "$archive")
    ;;
  install)
    [[ $# == 3 ]] || usage
    cd -- "$2"
    [[ ! -L .mason ]] || { printf '%s\n' 'Refusing a symlink at .mason.' >&2; exit 1; }
    mkdir -p -- .mason
    [[ ! -e .mason/memory && ! -L .mason/memory ]] || {
      printf '%s\n' 'Device memory already exists; nothing was overwritten.' >&2; exit 1;
    }
    stage=$(mktemp -d .mason/.import-XXXXXXXX)
    trap 'rm -rf -- "$stage"' EXIT
    tar -xf "$archive" --no-same-owner --no-same-permissions -C "$stage"
    # GNU mv: a racing destination must not be used or replaced.
    mv -T --no-clobber -- "$stage" .mason/memory
    [[ ! -d $stage ]] || { printf '%s\n' 'Device memory appeared; nothing was overwritten.' >&2; exit 1; }
    printf '%s\n' 'Installed .mason/memory; verify on the device before retiring the old directory contents.'
    ;;
  *) usage ;;
esac
