#!/usr/bin/env bash
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y age postgresql-client-17
echo /usr/lib/postgresql/17/bin >> "$GITHUB_PATH"
cd "$RUNNER_TEMP"
curl --fail --silent --show-error --location --output supabase.deb \
  https://github.com/supabase/cli/releases/download/v3.5.0/supabase_3.5.0_linux_amd64.deb
echo '19fbe60f2dbf341f605354c622cfc09730f20f827c2b165746328dd741c46697  supabase.deb' | sha256sum -c -
sudo dpkg -i supabase.deb
npm ci --prefix "$GITHUB_WORKSPACE/backend" --omit=dev --ignore-scripts --no-audit
