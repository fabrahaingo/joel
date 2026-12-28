import "dotenv/config";
import { runNotificationProcess } from "../notifications/runNotificationProcess.ts";
import { loadAllMessageApps } from "../utils/loadAllMessageApps.ts";
import { flushDebugLogs, logError } from "../utils/debugLogger.ts";
import umami from "../utils/umami.ts";
import { MessageApp } from "../types.ts";

await (async () => {
  try {
    const { messageApps, messageAppOptions } = await loadAllMessageApps();
    await runNotificationProcess(messageApps, messageAppOptions);

    console.log("Notification process completed");

    // Analytics events and debug alerts are sent in the background.
    await Promise.all([umami.flush(), flushDebugLogs()]);
    process.exit(0);
  } catch (error) {
    await logError(
      "Forced notification" as MessageApp,
      "Forced notification failed",
      error
    );
    await Promise.all([umami.flush(), flushDebugLogs()]);
    process.exit(1);
  }
})();
