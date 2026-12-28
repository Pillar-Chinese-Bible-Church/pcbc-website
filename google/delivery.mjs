// Separate image and entry point for direct, single-origin delivery.
import { directForm } from "./form-ingress.mjs";
import { operationalForm } from "./website-form.mjs";
import { serve } from "./server.mjs";

export function delivery(env, request=fetch) {
  return directForm(operationalForm(env,ip=>ip,request),env.CONTACT_MODE);
}

if(import.meta.main) serve(delivery(process.env));
