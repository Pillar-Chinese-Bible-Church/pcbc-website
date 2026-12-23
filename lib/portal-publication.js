// Pure policy shared by the workflow planner and regression tests.
export const validSha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
export function publicationInput(event, contract, repository) {
  if (event.action !== contract.eventType || event.repository?.full_name !== repository
      || event.sender?.id !== contract.actor.id || event.sender?.login !== contract.actor.login
      || event.sender?.type !== "Bot") throw new Error("untrustedPublisher");
  const p = event.client_payload;
  if (!p || !uuid(p.id) || ![p.base, p.head, p.target].every(validSha)
      || !Number.isSafeInteger(p.pr) || p.pr < 1
      || typeof p.kind !== "string" || !Object.hasOwn(contract.kinds, p.kind) || !contract.kinds[p.kind].enabled
      || Object.keys(p).some(k => !["id", "kind", "base", "head", "target", "pr"].includes(k))) {
    throw new Error("invalidPublication");
  }
  return p;
}
export function assertPublicationProvenance(p, contract, repository, pull, commit, preview, checks) {
  const kind = contract.kinds[p.kind];
  const branch = pull.head?.ref || "";
  const suffix = branch.slice(kind.branchPrefix.length);
  if (!pull.merged || pull.merge_commit_sha !== p.target || pull.head?.sha !== p.head
      || pull.head?.repo?.full_name !== repository || pull.base?.ref !== "main"
      || pull.user?.id !== contract.actor.id || pull.user?.login !== contract.actor.login
      || !branch.startsWith(kind.branchPrefix) || !uuid(suffix.replace(/-r\d+$/, "")) || !/-r\d+$/.test(suffix)
      || commit.sha !== p.target || commit.parents?.length !== 2
      || commit.parents[0]?.sha !== p.base || commit.parents[1]?.sha !== p.head
      || commit.tree?.sha !== preview.tree?.sha) throw new Error("unreviewedPublication");
  if (checks.total_count > 100 || !["github-actions", "cloudflare-workers-and-pages"].every(app =>
    checks.check_runs?.some(c => c.head_sha === p.head && c.app?.slug === app
      && (app !== "github-actions" || c.name === "check")
      && c.status === "completed" && c.conclusion === "success"))) throw new Error("previewChecksFailed");
}
export function assertPublicationDiff(p, contract, comparison) {
  const kind = contract.kinds[p.kind];
  const files = comparison.files;
  const allowedImage = p.kind === "sermon"
    ? /^src\/images\/bulletin-[a-f0-9]{64}\.jpg$/
    : /^src\/images\/event-[a-z0-9-]+-[a-f0-9]{16}\.jpg$/;
  if (!Array.isArray(files) || files.length < 1 || files.length > 1 + (kind.images ? kind.maxImages ?? 1 : 0)
      || !Number.isInteger(comparison.total_commits) || comparison.total_commits < 1
      || comparison.merge_base_commit?.sha !== p.base
      || !files.some(f => f.filename === kind.collection && f.status === "modified")
      || files.some(f => f.previous_filename)
      || files.some(f => f.filename !== kind.collection && !(kind.images && f.status === "added"
        && allowedImage.test(f.filename)))) {
    throw new Error("unreleasedWebsiteChanges");
  }
}
