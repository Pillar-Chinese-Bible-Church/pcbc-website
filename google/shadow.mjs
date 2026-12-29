// Explicit image entry. A missing configuration must never fall back to a
// public service, an unpinned reader, a developer credential or a publisher.
let code = "configuration";
try {
  const { verifyImage } = await import("./shadow-source.mjs");
  const build = verifyImage(process.env.SHADOW_BUILD);
  const { shadowSettings } = await import("./shadow-google.mjs");
  const settings = shadowSettings(process.env, build);
  const command = process.argv[2];
  if (process.argv.length !== 3 || !["compare", "serve"].includes(command)) throw Error();
  code = "startup";
  if (command === "compare") {
    const { compare } = await import("./shadow-compare.mjs");
    const { processCold } = await import("./shadow-cold.mjs");
    const report = await compare(settings, fetch, Date.now, processCold);
    console.log(JSON.stringify({ ...report, sourceVerified: true }));
    if (!report.ok) process.exitCode = 1;
  } else {
    if (!process.env.K_SERVICE || !process.env.K_REVISION) throw Error();
    const { followingReader } = await import("./shadow-reader.mjs");
    const { serve } = await import("./server.mjs");
    serve(await followingReader(settings));
  }
} catch {
  console.log(JSON.stringify({ ok: false, code }));
  process.exitCode = 1;
}
