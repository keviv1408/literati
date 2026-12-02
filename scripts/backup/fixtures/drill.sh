#!/usr/bin/env bash
# shellcheck disable=SC2016
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
node --test scripts/backup/test_verify_tls.cjs
work=$(mktemp -d)
export R2_ENDPOINT=http://127.0.0.1:55773 R2_BUCKET=literati-fixture
export AWS_ACCESS_KEY_ID=testing AWS_SECRET_ACCESS_KEY=testing
unset AWS_SESSION_TOKEN GAME_SAVE_DATABASE_URL
moto_server -H 127.0.0.1 -p 55773 >"$work/moto.log" 2>&1 &
server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for _ in {1..30}; do
  kill -0 "$server"
  if curl -fsS "$R2_ENDPOINT" >/dev/null 2>&1; then break; fi
  sleep 1
done
kill -0 "$server"
aws --endpoint-url "$R2_ENDPOINT" --region us-east-1 s3api create-bucket --bucket "$R2_BUCKET" >/dev/null
age-keygen -o "$work/identity" 2>/dev/null
BACKUP_AGE_RECIPIENT=$(age-keygen -y "$work/identity")
export BACKUP_AGE_RECIPIENT
export RELEASE_SHA=1111111111111111111111111111111111111111

scripts/backup/isolated.sh bash -euc '
  node scripts/backup/fixtures/seed.cjs
  python3 scripts/backup/fixtures/auth_skew.py source
  unset SUPABASE_SERVICE_ROLE_KEY
  python3 scripts/backup/run.py daily
  python3 scripts/backup/run.py pre-migration "$RELEASE_SHA"
'
# Re-running a migration must work even when its source is already unavailable.
PGDATABASE=postgresql://127.0.0.1:1/missing python3 scripts/backup/run.py pre-migration "$RELEASE_SHA"
BACKUP_AGE_IDENTITY=$(cat "$work/identity")
export BACKUP_AGE_IDENTITY
scripts/backup/isolated.sh bash -euc '
  python3 scripts/backup/fixtures/auth_skew.py target "release/$RELEASE_SHA"
  python3 scripts/backup/run.py restore "release/$RELEASE_SHA"
  python3 scripts/backup/fixtures/auth_skew.py check
  psql --dbname "$PGDATABASE" -Xq -v ON_ERROR_STOP=1 -f scripts/backup/fixtures/check-rls.sql
  if output=$(python3 scripts/backup/run.py restore "release/$RELEASE_SHA" 2>&1); then
    echo "Restore accepted a populated target." >&2
    exit 1
  fi
  [[ "$output" == *"target already contains application or player data"* ]]
  echo "Populated target refused."
'
python3 scripts/backup/run.py release-verified "$RELEASE_SHA"
BACKUP_TEST_S3_ENDPOINT="$R2_ENDPOINT" python3 -m unittest discover -s scripts/backup -p 'test_*.py' -v
