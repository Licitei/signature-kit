#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
base="${AUTO_PLACEMENT_BASE:-$HOME/.cache/ci-tmp/auto-placement-corpus}"
venv="$base/venv"
export AUTO_PLACEMENT_WORK="$base/work"
export PYTHONDONTWRITEBYTECODE=1
mkdir -p "$AUTO_PLACEMENT_WORK"
if [ ! -x "$venv/bin/python" ]; then
  python3 -m venv "$venv"
  "$venv/bin/pip" install -q -r "$here/requirements.txt"
fi
cd "$here"
"$venv/bin/python" generate.py "$@"
"$venv/bin/python" validate.py
