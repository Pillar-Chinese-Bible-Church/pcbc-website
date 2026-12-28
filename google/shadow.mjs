// Explicit image entry. A missing configuration must never fall back to a
// public service, an unpinned reader, a developer credential or a publisher.
let code = "configuration";
try {
  const { verifyImage } = await import("./shadow-source.mjs");
  const build = verifyImage(process.env.SHADOW_BUILD);
  const { shadowSettings, shadowSource } = await import("./shadow-google.mjs");
  const settings = shadowSettings(process.env, build);
  const command = process.argv[2];
  if (process.argv.length !== 3 || !["compare", "serve"].includes(command)) throw Error();
  code = "startup";
  if (command === "compare") {
    const { compare } = await import("./shadow-compare.mjs");
    const report = await compare(settings);
    console.log(JSON.stringify({ ...report, sourceVerified: true }));
    if (!report.ok) process.exitCode = 1;
  } else {
    const { shadowReader, privateService } = await import("./shadow-reader.mjs");
    const { serve } = await import("./server.mjs");
    const { apex } = await import("./canonical.mjs");
    const { handle } = await shadowReader(shadowSource(settings), settings);
    for (const path of ["/assets/release.json", "/sunday-school/"]) {
      const probe = await handle(new Request(apex + path));
      if (!probe.ok || probe.headers.get("X-PCBC-Build") !== build) throw Error();
    }
    serve(privateService(handle));
  }
} catch {
  console.log(JSON.stringify({ ok: false, code }));
  process.exitCode = 1;
}
