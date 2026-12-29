export function authorizedRequest(request) {
  let auth;
  return async function get(url, options = {}, timeoutMs = 5000) {
    if (!auth || auth.expires < Date.now()) {
      const response = await request("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        { redirect: "error", headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(2000) });
      if (!response.ok || response.headers.get("metadata-flavor") !== "Google") throw new Error("Identity unavailable");
      const { access_token, expires_in } = await response.json();
      if (!access_token || !(expires_in > 60)) throw new Error("Invalid identity");
      auth = { token: access_token, expires: Date.now() + (expires_in - 60) * 1000 };
    }
    return request(url, { ...options, redirect: "error", headers: { ...options.headers, Authorization: "Bearer " + auth.token },
      signal: AbortSignal.timeout(timeoutMs) });
  };
}
