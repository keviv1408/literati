#!/usr/bin/env bash
# Applies the migrations to a new, empty PostgreSQL cluster and runs every database test on it.
# Run `npm ci` in backend/ first and set PGHOST, PGPORT and PGUSER. The user must be a superuser.
set -euo pipefail

if [[ "${PGHOST:-}" != localhost && "${PGHOST:-}" != 127.0.0.1 ]]; then
  echo 'Refusing to run: PGHOST must be localhost or 127.0.0.1.' >&2
  exit 1
fi
# libpq prefers both of these over PGHOST.
unset PGHOSTADDR PGSERVICE
# Migration order must not depend on the machine's locale.
export LC_ALL=C PGCLIENTENCODING=UTF8

cd "$(dirname "${BASH_SOURCE[0]}")/.."

_sql() {
  echo "$1"
  psql -X -q -v ON_ERROR_STOP=1 "${@:2}" -f "$1" > /dev/null
}

# Roles outlive a database, so this stops on a cluster that was already used, before it changes anything.
_sql test/setup/supabase.sql --single-transaction

upgrades=' '
for migration in supabase/migrations/*.sql; do
  name=${migration##*/}
  case $name in
    # Later files replace these two and conflict with them.
    002_create_user_profiles.sql | 003_oauth_auto_profile.sql) continue ;;
  esac
  # An upgrade test seeds the old schema and then includes its own migration.
  upgrade=$(grep -lE "^\\\\ir .*/$name" test/*.sql || true)
  _sql "${upgrade:-$migration}"
  upgrades+="$upgrade "
done

for test in test/*.sql; do
  [[ $upgrades == *" $test "* ]] || _sql "$test"
done

for test in test/*Concurrency.cjs; do
  echo "$test"
  node "$test"
done
