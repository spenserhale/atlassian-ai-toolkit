import { buildCommand } from "@stricli/core";
import { bunSecretStore, loadCredentials } from "@atlassian-ai-toolkit/sdk";
import { runCommand } from "../../errors.js";
import { CONNECTED_APPS_URL, signOut } from "../../lib/oauth-login.js";
import { dryRunFlag, jsonFlag } from "./shared.js";

interface AuthLogoutFlags {
  readonly "dry-run": boolean;
  readonly json: boolean;
}

export const authLogoutCommand = buildCommand({
  docs: {
    brief: "Remove the OAuth sign-in from the OS keychain",
    fullDescription:
      "Deletes the saved sign-in. The OAuth app's client ID and secret stay in the keychain, so the next " +
      "`auth login` only needs the browser; `auth delete oauth --yes` removes them too. Atlassian documents " +
      `no way for an app to revoke its own grant: to cut the app off on Atlassian's side, remove it under ` +
      `Connected apps (${CONNECTED_APPS_URL}). A stored API token is used again after logout.`,
  },
  parameters: {
    flags: { ...dryRunFlag, ...jsonFlag },
  },
  async func(this: void, flags: AuthLogoutFlags) {
    await runCommand(flags.json, async () => {
      const store = bunSecretStore();
      const result = await signOut(store, flags["dry-run"]);
      const after = result.status === "signed_out" ? await loadCredentials({ secretStore: store }) : undefined;
      const fallback = after?.values.ATLASSIAN_API_TOKEN !== undefined ? "api_token" : "none";
      const payload = { ...result, ...(after ? { now_using: fallback } : {}), revoke_url: CONNECTED_APPS_URL };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      const site = result.site_url ? ` of ${result.site_url}` : "";
      if (result.status === "not_signed_in") {
        console.log(`Not signed in with OAuth; nothing to remove from ${result.store}.`);
        return;
      }
      if (result.status === "would_sign_out") {
        console.log(`Would sign out${site} by removing the sign-in from ${result.store}.`);
        return;
      }
      const lines = [
        `Signed out${site}.`,
        fallback === "api_token" ? "Commands use the stored API token again." : "No API token is set, so commands need `atlassian auth login` again.",
        "The OAuth app's client ID and secret stay in the keychain; `atlassian auth delete oauth --yes` removes them.",
        `To revoke the app's access on Atlassian's side, remove it under Connected apps: ${CONNECTED_APPS_URL}`,
      ];
      console.log(lines.join("\n"));
    });
  },
});
