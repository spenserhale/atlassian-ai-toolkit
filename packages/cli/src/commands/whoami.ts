import { buildCommand } from "@stricli/core";
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";
import { runCommand } from "../errors.js";

interface WhoamiFlags {
  readonly json: boolean;
}

export const whoamiCommand = buildCommand({
  docs: {
    brief: "Show the signed-in user's account ID, name, and site",
    fullDescription: "In user fields such as --field assignee=me, `me` names this user.",
  },
  parameters: {
    flags: {
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
  },
  async func(this: void, flags: WhoamiFlags) {
    await runCommand(flags.json, async () => {
      const user = await new AtlassianClient(await loadConfig()).whoami();
      if (flags.json) {
        console.log(JSON.stringify(user, null, 2));
        return;
      }
      const lines = [`account_id: ${user.accountId}`];
      if (user.displayName !== undefined) lines.push(`display_name: ${user.displayName}`);
      if (user.emailAddress !== undefined) lines.push(`email: ${user.emailAddress}`);
      if (user.timeZone !== undefined) lines.push(`time_zone: ${user.timeZone}`);
      lines.push(`site: ${user.site}`);
      console.log(lines.join("\n"));
    });
  },
});
