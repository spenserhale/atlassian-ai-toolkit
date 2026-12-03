import { buildRouteMap } from "@stricli/core";
import { authDeleteCommand } from "./delete.js";
import { authListCommand } from "./list.js";
import { authLoginCommand } from "./login.js";
import { authLogoutCommand } from "./logout.js";
import { authMigrateCommand } from "./migrate.js";
import { authSetCommand } from "./set.js";

export const authRoutes = buildRouteMap({
  routes: {
    login: authLoginCommand,
    logout: authLogoutCommand,
    set: authSetCommand,
    list: authListCommand,
    delete: authDeleteCommand,
    migrate: authMigrateCommand,
  },
  docs: {
    brief: "Sign in with OAuth, or store, list, and remove credentials in the OS keychain",
  },
});
