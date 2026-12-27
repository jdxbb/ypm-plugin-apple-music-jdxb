#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x ".tools/sdk/go/bin/go" ]]; then
 export PATH="$PWD/.tools/sdk/go/bin:$PATH" GOCACHE="$PWD/.tools/gocache"
fi
if [[ "${1:-}" == "--helper-only" ]]; then
 node --input-type=module -e 'import { buildLocal } from "./plugin/scripts/release-inputs.mjs"; await buildLocal({ helperOnly: true });'
else
 node --input-type=module -e 'import { buildLocal } from "./plugin/scripts/release-inputs.mjs"; await buildLocal();'
fi
