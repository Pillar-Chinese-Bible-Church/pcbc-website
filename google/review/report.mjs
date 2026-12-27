// Render only local, release-verified measurements. Images stay in the local
// evidence directory. The report loads no external scripts, analytics or fonts.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import assert from "node:assert/strict";
import { sourceSha, pin, live, review, quantile } from "./paired.mjs";
const [output, ...inputs] = process.argv.slice(2);
assert.ok(output && inputs.length);
const esc = value => String(value ?? "–").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const row = cells => "<tr>" + cells.map(cell => "<td>" + esc(cell) + "</td>").join("") + "</tr>";
const table = (headers, rows) => '<div class="scroll"><table><thead><tr>' +
  headers.map(label => "<th>" + esc(label) + "</th>").join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
const delivery = [], deployments = [];
const verifiedMail = new Set(), cohorts = [], transfer = [], browser = [], timings = [], pages = [], images = [], windows = new Set(), notes = [];
for (const file of inputs) {
  const data = JSON.parse(readFileSync(file));
  const report = data.report ?? data;
  assert.equal(report.pin ?? report.release, pin);
  if (report.sourceSha) assert.equal(report.sourceSha, sourceSha);
  if (report.region) windows.add(report.region + " · " + report.window + " · " + (report.started || report.began).slice(0,16).replace("T"," ") + " UTC");
  if (report.deployment) {
    const {revision,digest,reader} = report.deployment;
    assert.match(revision,/^phase7-site-[0-9]{5}-[a-z0-9]{3}$/);
    assert.match(reader,/^[0-9a-f]{7,40}$/);
    assert.match(digest,/^[0-9a-f]{64}$/);
    deployments.push("Operator-confirmed revision "+esc(revision)+" · reader "+esc(reader)+"<br>Image <code>sha256:"+esc(digest)+"</code>");
    if (!report.delivery) continue;
  }
  if (report.delivery) {
    for (const {path,offered,left,right,issues} of report.delivery) {
      delivery.push(row([path,offered,left?.status,right.status,right.redirect,right.type,right.encoding,right.bytes,
        right.varyEncoding ? "yes":"no",right.policy,right.noindex ? "yes":"no",right.security.join(", "),issues.join(", ")||"OK"]));
    }
    continue;
  }
  if (report.rows?.every(r => "publicAddress" in r)) {
    for (const r of report.rows) if (r.links && r.publicAddress && r.text && !r.unresolvedWrappers) verifiedMail.add(r.path);
    continue;
  }
  if (report.outcomes) {
    for (const entry of report.outcomes) {
      const { device, path, n, failed, live:a, review:b, differences } = entry;
      const delta = n ? b.lcpP75 - a.lcpP75 : null;
      const gate = failed || differences ? "Review" : n < 10 ? "Incomplete" :
        b.lcpP75 > 2500 || delta > 300 ? "Outside target" : "In range";
      browser.push(row([path,device,n,a.lcpP75,b.lcpP75,delta,a.ttfbP95,b.ttfbP95,a.clsP75,b.clsP75,
        a.bytesP50,b.bytesP50,failed,differences,gate]));
    }
    for (const sample of report.samples.filter(s => s.visual)) {
      assert.match(sample.key,/^[a-z]+$/);
      assert.match(sample.device,/^(desktop|mobile)$/);
      const src = side => "data:image/png;base64," + readFileSync(join(dirname(resolve(file)), sample.key+"-"+sample.device+"-"+side+".png")).toString("base64");
      const figure = (label,side) => '<figure><figcaption>'+label+'</figcaption><img loading="lazy" alt="'+label+'" src="'+esc(src(side))+'"></figure>';
      images.push("<h3>"+esc(sample.key)+" · "+esc(sample.device)+" · "+esc(sample.visual.changedPct)+
        "% changed pixels</h3><div class='pair'>"+figure("Cloudflare","live")+figure("Firebase","review")+"</div>");
    }
  } else if (data.report) {
    for (const { path, attempts, live:a, review:b, delta95, excluded, normalizedOnly, issues, cohorts:groups } of report.rows) {
      const mismatch = data.samples.filter(s => s.path===path && s.live?.encoding === "gzip" && s.review?.encoding === "identity");
      if (mismatch.length) {
        const left = quantile(mismatch.map(s=>s.live.bytes), .5);
        const right = quantile(mismatch.map(s=>s.review.bytes), .5);
        transfer.push(row([path,mismatch.length,left,right,right-left]));
        if (attempts === mismatch.length) continue;
      }
      for (const [tags,group] of Object.entries(groups)) {
        cohorts.push(row([path, tags, group.n, group.liveP50,group.reviewP50,group.liveP95,group.reviewP95,group.delta95]));
      }
      const caches = r => Object.entries(r.cache).map(([k,n]) => k+" × "+n).join(", ");
      timings.push(row([path, report.region, report.window,report.encoding,attempts-excluded,a.bytesP50,b.bytesP50, a.p50, b.p50, a.p95,b.p95,delta95,
        caches(a),caches(b),normalizedOnly,excluded,issues.join(", ")]));
    }
  } else {
    const matches = new Map();
    for (const item of report.rows) {
      const key = item.match || "error";
      matches.set(key,(matches.get(key)||0)+1);
      if (item.issues.length) {
        let detail = item.issues.join(", ");
        if (verifiedMail.has(item.path) && detail === "body") detail = "Email wrapper. Browser text and links matched.";
        if (item.path.endsWith(".js") && detail === "type" && item.match === "exact") detail = "Same bytes. application/javascript vs text/javascript.";
        if (item.path.endsWith("/404.html") && item.left?.status===308 && item.right?.status===200) detail = "Google served the document directly. Missing-page URLs tested separately.";
        pages.push(row([item.path, item.left?.status,item.right?.status,detail]));
      }
    }
    notes.push([...matches.entries()].map(([k,n]) => k+" × "+n).join(", "));
  }
}
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>PCBC · Website comparison</title>
<style>body{font:16px/1.5 system-ui;color:#1c3538;background:#f9faf6;max-width:1400px;margin:auto;padding:3vw}h1,h2{font-family:Georgia,serif}h1{font-size:38px}h2{margin-top:40px}h3{text-transform:capitalize}a{color:#145d61}.pair{display:grid;grid-template-columns:1fr 1fr;gap:14px}figure{margin:0}img{max-width:100%;border:1px solid #cbd6d5}figcaption{font-weight:bold}table{border-collapse:collapse;width:100%;font-size:13px;background:white}th,td{padding:10px;border-bottom:1px solid #d9dfdd;text-align:left}th{color:white;background:#21474d}.scroll{overflow:auto}p{max-width:95ch}code{word-break:break-all}tr:nth-child(even){background:#eff4ef}td:first-child{overflow-wrap:anywhere;min-width:115px}img{display:block;margin:auto}summary{padding:14px 0;cursor:pointer;font-weight:bold}</style>
<h1>PCBC website comparison</h1><p><b>Pre-cutover review only</b> · <a href="${live}">Cloudflare</a> and <a href="${review}">Firebase</a></p>
${deployments.length ? '<p>'+deployments.join("<br>")+'</p>' : ""}
<p>Source <code>${sourceSha}</code><br>Release <code>${pin}</code></p><p>${[...windows].map(esc).join("<br>")}</p>
<p>All timing values are milliseconds. These lab runs exclude third-party requests, including fonts and embeds. Extra regions, a second observation window, confirmed cold starts and owner review are separate sign-off requirements.</p>
${timings.length ? '<h2>Anonymous HTTP comparison</h2><p>Priming excluded. Timing differences are Google minus Cloudflare. Cache labels come from response headers. Mixed cohorts remain descriptive. HTML normalization accounts for Cloudflare email wrappers, scripts and whitespace.</p>'+table(["Path","Region","Window","Offered","Pairs","CF bytes","Google bytes","CF p50","Google p50","CF p95","Google p95","Δ p95","CF cache","Google cache","Normalized","Excluded","Issues"],timings) : ""}
${cohorts.length ? '<details><summary>Timing by cache observation</summary>'+table(["Path","CF / Google","Pairs","CF p50","Google p50","CF p95","Google p95","Δ p95"],cohorts)+'</details>' : ""}
${transfer.length ? '<h2>Transfer size</h2><p>When both hosts were offered gzip, Firebase sent larger uncompressed responses. These pairs are excluded from timing comparisons. The table shows median transferred body bytes.</p>'+table(["Path","Pairs","Cloudflare gzip","Firebase identity","Extra bytes"],transfer) : ""}
${delivery.length ? '<h2>Hosted delivery</h2><p>First, repeat requests to the review host with gzip and identity, comparing the decoded bodies. Then compare aliases to live status and redirect destinations without following redirects. All columns after CF status describe the Google response. Security lists missing or changed policy headers. Vary refers to Accept-Encoding.</p>'+table(["Path","Offered","CF status","Google status","Redirect","Type","Encoding","Bytes","Vary","Cache-Control","Noindex","Security","Checks"],delivery) : ""}
${browser.length ? '<h2>Browser lab</h2><p>Fresh desktop and Pixel 7 contexts. LCP and CLS use p75, transfer bytes use the median. Review flags include first-party failures, visible text, links, overflow and screenshot differences.</p>'+table(["Path","Device","Pairs","CF LCP","Google LCP","Δ LCP","CF TTFB p95","Google TTFB p95","CF CLS","Google CLS","CF bytes","Google bytes","Failed","Review","Observation"],browser) : ""}
${notes.length ? '<h2>Public routes</h2><p>'+notes.map(esc).join("<br>")+'</p>'+ (pages.length ? table(["Path","Cloudflare","Google","Issue"],pages) : "<p>No unexplained route differences in these samples.</p>") : ""}
${images.length ? '<h2>Side by side</h2><p>First viewport, with motion reduced. A pixel counts as changed when any color channel differs by more than 15 out of 255.</p>'+images.join("") : ""}
</html>`;
writeFileSync(output,html,{flag:"wx"});
