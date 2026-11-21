const identity = require("./helpers/appIdentity");

class AppReleaseInfo {
  async getAppVersion() {
    return { version: identity.version };
  }

  hasStagedUpdate() {
    return false;
  }

  deferInstallOnQuit() {}

  invalidatePolicy() {}

  async refreshPolicy() {}

  updatePolicy() {}

  cleanup() {}
}

module.exports = AppReleaseInfo;
