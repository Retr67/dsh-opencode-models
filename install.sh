#!/bin/sh
set -eu
profile=web
action=install
source=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p|--profile) profile="${2:?missing profile}"; shift 2 ;;
    -s|--spec|--source) source="${2:?missing source}"; shift 2 ;;
    install|upgrade|remove|check) action=$1; shift ;;
    *) echo 'Usage: sh install.sh [install|upgrade|remove|check] [-p profile]' >&2; exit 2 ;;
  esac
done
root=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
if [ -n "$source" ]; then exec node "$root/manage.mjs" "$action" "$profile" "$source"; fi
exec node "$root/manage.mjs" "$action" "$profile"
