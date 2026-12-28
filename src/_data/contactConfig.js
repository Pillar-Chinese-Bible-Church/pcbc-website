import { contactPolicy, deliveryPolicy, directEndpoint } from "../../lib/security-headers.js";

export default function contactConfig() {
  const env = process.env;
  // Local builds exercise the same templates and browser code with a
  // non-operational key. Delivery still requires the exact production origin.
  const mode = env.PCBC_CONTACT_MODE ?? "production";
  const key = env.PCBC_CONTACT_KEY ?? "offline";
  if (!["production", "verify-only", "review-delivery"].includes(mode) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Error("Invalid form settings");
  return { mode, key, policy: mode === "verify-only" ? contactPolicy : deliveryPolicy(directEndpoint).contactPolicy };
}
