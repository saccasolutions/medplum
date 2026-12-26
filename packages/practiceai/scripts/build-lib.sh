#!/usr/bin/env bash
# Build the package as a library another repository can install (README "Library"):
#   dist/index.mjs       one ES module; its only dependency is @medplum/core
#   dist/types/          type declarations
#   dist/*.tgz           both, packed (npm install <path to it>)
# Needs only the root node_modules (esbuild, typescript). Nothing is published.
set -euo pipefail
PKG="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PKG"
rm -rf dist
npx --no-install esbuild src/index.ts --bundle --platform=node --format=esm --target=node22 \
  --external:@medplum/core --outfile=dist/index.mjs --log-level=warning
npx --no-install tsc -p tsconfig.lib.json
npm pack --pack-destination dist --silent
