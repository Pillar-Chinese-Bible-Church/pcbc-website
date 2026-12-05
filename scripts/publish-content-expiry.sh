#!/usr/bin/env bash
set -euo pipefail

base=$(git rev-parse HEAD)
collections=(content/events.yml content/sermons.yml)
node scripts/prune-published-content.mjs --write
if git diff --quiet -- "${collections[@]}"; then
  exit 0
fi

refs_match_base() {
  local refs
  refs=$(git ls-remote --refs --sort=refname origin refs/heads/main refs/heads/live) || return 2
  [[ "$refs" == "$base"$'\trefs/heads/live\n'"$base"$'\trefs/heads/main' ]]
}

require_current_refs() {
  local result=0
  refs_match_base || result=$?
  if [[ "$result" == 1 ]]; then
    echo "Expiry deferred because main or live advanced or has unpublished changes."
    exit 0
  fi
  return "$result"
}

require_current_refs
node --input-type=module - "$base" <<'JS'
import contract from "./schemas/portal-publishing.json" with { type: "json" };
const { origin, marker, branch } = contract.production;
const response = await fetch(`${origin}${marker}?check=${Date.now()}`, {
  cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw new Error("Could not verify the production website.");
const release = await response.json();
if (release.version !== 1 || release.branch !== branch || release.revision !== process.argv[2]) {
  throw new Error("Wait for the existing production release before cleaning up published content.");
}
JS

branch="maintenance/content-expiry-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --only -m 'Remove expired published content' -- "${collections[@]}"
target=$(git rev-parse HEAD)
gh auth setup-git --hostname github.com
git push origin "$target:refs/heads/$branch"
trap 'git push origin --delete "$branch" || echo "Unable to remove temporary branch $branch"' EXIT

# Run the same required check on the candidate SHA before touching either release ref.
run_id=$(gh api --method POST -H 'X-GitHub-Api-Version: 2026-03-10' \
  "repos/$GITHUB_REPOSITORY/actions/workflows/check.yml/dispatches" -f ref="$branch" --jq '.workflow_run_id')
[[ "$run_id" =~ ^[1-9][0-9]*$ ]]
echo "Waiting for website check: https://github.com/$GITHUB_REPOSITORY/actions/runs/$run_id"
for ((attempt=0; attempt<60; attempt++)); do
  run=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id" \
    --jq '[.status, (.conclusion // "-"), .head_sha] | @tsv')
  IFS=$'\t' read -r status conclusion checked <<< "$run"
  test "$checked" = "$target"
  if [[ "$status" == completed ]]; then
    break
  fi
  sleep 15
done
if [[ "$status" != completed || "$conclusion" != success ]]; then
  echo "Required website check failed or did not finish."
  exit 1
fi

require_current_refs
# Both updates are fast-forwards from base. A rejected main update must leave live unchanged.
GH_TOKEN="${WEBSITE_RELEASE_TOKEN:-$GH_TOKEN}" git push --atomic origin "$target:refs/heads/main" "$target:refs/heads/live"
