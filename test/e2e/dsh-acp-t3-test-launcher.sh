#!/usr/bin/env sh
# Test-only launcher seam for isolated E2E suites (never used in production T3 config).
set -eu
exec env -i \
  PATH="$(dirname -- "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" \
  HOME="$DSH_TEST_DEV_HOME" \
  DSH_HOME="$DSH_TEST_DEV_HOME" \
  XDG_CONFIG_HOME="$DSH_TEST_DEV_HOME/.config" \
  XDG_CACHE_HOME="$DSH_TEST_DEV_HOME/.cache" \
  XDG_DATA_HOME="$DSH_TEST_DEV_HOME/.local/share" \
  LANG="C.UTF-8" \
  LC_ALL="C.UTF-8" \
  TERM="dumb" \
  DSH_T3_ALLOWED_ROOTS="$DSH_TEST_ALLOWED_ROOTS" \
  "$DSH_TEST_BIN" --profile acp --patch "$DSH_TEST_PATCH"
