#!/usr/bin/env bash
set -euo pipefail
umask 077

# A unique project ID prevents the CLI from reusing a previous drill volume.
work=$(mktemp -d "${TMPDIR:-/tmp}/literati-drill.XXXXXXXX")
project="literati-drill-$(basename "$work" | cut -d. -f2 | tr '[:upper:]' '[:lower:]')"
cleanup() {
  local status=$?
  if ! supabase stop --workdir "$work" --project-id "$project" --no-backup >/dev/null 2>&1; then
    echo "Could not remove the disposable stack. Run supabase stop --project-id $project --no-backup." >&2
    status=1
  fi
  docker network rm "$project" >/dev/null 2>&1 || true
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

docker network create --opt com.docker.network.bridge.host_binding_ipv4=127.0.0.1 "$project" >/dev/null
mkdir "$work/supabase"
cat > "$work/supabase/config.toml" <<CONFIG
project_id = "$project"
[api]
port = 55771
[db]
port = 55772
major_version = 17
[db.migrations]
enabled = false
[db.seed]
enabled = false
CONFIG
if ! supabase start --network-id "$project" --workdir "$work" \
  --exclude realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor \
  > /dev/null 2>&1; then
  echo 'Disposable Supabase startup failed. Check Docker, ports 55771/55772 and CLI version.' >&2
  exit 1
fi

# Docker Desktop can ignore the network's loopback setting. Only synthetic loopback-store tests may run there.
case "${RUNNER_OS:-local}/${R2_ENDPOINT:-}" in
  local/http://127.0.0.1:55773) ;;
  *)
    for service in db kong; do
      ports=$(docker port "supabase_${service}_$project")
      if ! awk 'NF != 3 || $3 !~ /^127\.0\.0\.1:[0-9]+$/ {bad=1} END {exit (NR == 0 || bad)}' <<< "$ports"; then
        echo 'Restore stopped before download. Docker must bind the drill ports to loopback.' >&2
        exit 1
      fi
    done ;;
esac

# The CLI status also contains keys. Consume it only inside a private temporary directory.
supabase status --workdir "$work" -o json > "$work/status.json" 2>/dev/null
PGDATABASE=$(jq -er .DB_URL "$work/status.json")
SUPABASE_URL=$(jq -er .API_URL "$work/status.json")
SUPABASE_SERVICE_ROLE_KEY=$(jq -er .SERVICE_ROLE_KEY "$work/status.json")
export PGDATABASE SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY
"$@"
