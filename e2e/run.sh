#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -p "$root/e2e/output"
output=$(mktemp -d "$root/e2e/output/run.XXXXXXXX")
image="mypass-browser-lab:local"
printf 'Browser lab artifacts: %s\n' "$output"
if ! docker build --file "$root/e2e/Dockerfile" --tag "$image" "$root"; then
  printf '%s\n' '{"fatal":"Docker image build failed","scenarios":[]}' > "$output/results.json"
  exit 1
fi
status=0
docker run --rm --init --network none --read-only --shm-size=256m \
  --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev \
  --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,source=$output,target=/output" "$image" "$@" || status=$?
if [[ ! -f "$output/results.json" ]]; then
  printf '{"fatal":"Docker runtime exited before the lab started","exitCode":%d,"scenarios":[]}\n' \
    "$status" > "$output/results.json"
  exit 1
fi
exit "$status"
