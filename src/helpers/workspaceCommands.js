// Existing App business operations shared by Native IPC and the remote
// workspace. Machine controls, credentials and account switching are excluded.
const catalog = require("../remote/workspace-catalog.json");
const channels = Object.freeze(
  Object.fromEntries(catalog.map(({ channel, operation }) => [channel, operation]))
);
module.exports = { channels };
