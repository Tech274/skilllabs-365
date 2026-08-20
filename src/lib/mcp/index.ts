import { auth, defineMcp } from "@lovable.dev/mcp-js";
import whoami from "./tools/whoami";
import listLabTemplates from "./tools/list-lab-templates";
import listLabs from "./tools/list-labs";
import getLabTimeline from "./tools/get-lab-timeline";
import listSessions from "./tools/list-sessions";
import getLabCost from "./tools/get-lab-cost";
import stopLab from "./tools/stop-lab";

// The OAuth issuer must be the direct Supabase host, built from the project ref
// (Vite inlines this as a literal at build time, so it stays import-safe).
const projectRef = import.meta.env.VITE_SUPABASE_PROJECT_ID ?? "project-ref-unset";

export default defineMcp({
  name: "skilltrack-365-labs",
  title: "Skilltrack-365 Labs",
  version: "0.1.0",
  instructions:
    "Tools for Skilltrack-365 Labs, a cloud lab platform running Azure and AWS lab VMs behind a Guacamole gateway. " +
    "Use `whoami` to identify the signed-in user, `list_lab_templates` to see what can be launched, `list_labs` to see their lab VMs, " +
    "`get_lab_timeline` to diagnose a failed or slow launch, `list_sessions` for remote-desktop session health, " +
    "`get_lab_cost` for per-lab spend, and `stop_lab` to stop or delete a lab the user owns. All tools act as the signed-in user.",
  auth: auth.oauth.issuer({
    issuer: `https://${projectRef}.supabase.co/auth/v1`,
    acceptedAudiences: "authenticated",
  }),
  tools: [whoami, listLabTemplates, listLabs, getLabTimeline, listSessions, getLabCost, stopLab],
});
