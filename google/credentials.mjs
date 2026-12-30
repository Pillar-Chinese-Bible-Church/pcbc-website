export function authorizedRequest(request) {
  let auth, pending;
  async function refresh() {
    const response = await request("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { redirect: "error", headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(2000) });
    if (!response.ok || response.headers.get("metadata-flavor") !== "Google") throw new Error("Identity unavailable");
    const { access_token, expires_in } = await response.json();
    if (!access_token || !(expires_in > 60)) throw new Error("Invalid identity");
    auth = { token: access_token, expires: Date.now() + (expires_in - 60) * 1000 };
  }
  return async function get(url, options = {}, { timeoutMs = 5000, remaining } = {}) {
    if (!auth || auth.expires <= Date.now()) {
      // The refresh has its own timeout. A short lease only stops that caller waiting.
      const deadline = remaining && AbortSignal.timeout(Math.min(2000, remaining()));
      pending ??= refresh().finally(() => { pending = undefined; });
      if (!deadline) await pending;
      else {
        const { promise, reject } = Promise.withResolvers();
        const expire = () => reject(deadline.reason);
        deadline.addEventListener("abort", expire, { once: true });
        try { await Promise.race([pending, promise]); }
        finally { deadline.removeEventListener("abort", expire); }
      }
    }
    // Recheck after a token refresh before starting the actual request.
    const signal = AbortSignal.timeout(remaining ? Math.min(timeoutMs, remaining()) : timeoutMs);
    return request(url, { ...options, redirect: "error", headers: { ...options.headers, Authorization: "Bearer " + auth.token },
      signal });
  };
}
