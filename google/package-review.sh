#!/bin/sh
# Run from the isolated website worktree. Output contains no editor inputs.
set -eu
pin=${1:?Pass the previously verified benchmark release ID}
out=${2:?Pass a new local tar.gz filename}
test ! -e "$out"
node google/check-benchmark.mjs .cache/benchmark "$pin"
export COPYFILE_DISABLE=1
tar -czf "$out" Dockerfile.google Dockerfile.google.dockerignore package.json package-lock.json \
  lib/weekly-bulletin.js lib/security-headers.js lib/sermon-archive.js lib/sermon-calendar.js lib/locales.js \
  google/benchmark.mjs google/review-headers.mjs google/storage.mjs google/reader.mjs google/credentials.mjs google/server.mjs google/release.mjs \
  google/contact.mjs google/capture.mjs google/contact-message.mjs .cache/benchmark/manifest.json .cache/benchmark/files
