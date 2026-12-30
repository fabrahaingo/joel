import "dotenv/config";
import umami from "../utils/umami.ts";

import {
  SignalEnvelopeMessage,
  SignalRestClient,
  signalSenderId
} from "../utils/signalRestClient.ts";
import { createChatQueue } from "../utils/chatQueue.ts";
import { mongodbConnect, mongodbDisconnect } from "../db.ts";
import {
  adoptSignalAccountId,
  SignalSession
} from "../entities/SignalSession.ts";
import { startDailyNotificationJobs } from "../notifications/notificationScheduler.ts";
import { flushDebugLogs, logError, logWarning } from "../utils/debugLogger.ts";
import { handleIncomingMessage } from "../utils/messageWorkflow.ts";
import { mongoProbe, startHealthServer } from "../utils/healthServer.ts";
import { healthPort } from "../utils/healthProbe.ts";
import { isBlankEnv } from "../utils/env.utils.ts";

const { SIGNAL_PHONE_NUMBER, SIGNAL_API_URL } = process.env;

if (isBlankEnv(SIGNAL_PHONE_NUMBER) || isBlankEnv(SIGNAL_API_URL)) {
  console.log("Signal: env is not set, bot did not start \u{1F6A9}");
  process.exit(0);
}

// Docker kills the container after stop_grace_period (docker-compose.signal.yml).
const SHUTDOWN_DEADLINE_MS = 25_000;

await (async () => {
  let healthServer: ReturnType<typeof startHealthServer> | undefined;
  try {
    // Talks to the signal-cli-rest-api service over HTTP (send) + WebSocket
    // (receive). No local signal-cli process.
    const signalCli = new SignalRestClient(SIGNAL_API_URL, SIGNAL_PHONE_NUMBER);

    // One sender's messages run in order: two at once could each create the
    // account, or answer a question before it is asked.
    const inbound = createChatQueue((error) =>
      logError("Signal", "Error processing command", error)
    );

    // Register stopper
    let shuttingDown = false;

    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;

      console.log(`Signal: Received ${signal}, shutting down...`);

      // Safety net: if a command or something else keeps the process alive,
      // force exit.
      setTimeout(
        () => process.exit(process.exitCode ?? 1),
        SHUTDOWN_DEADLINE_MS
      ).unref();

      try {
        signalCli.disconnect();
        healthServer?.close();
        // The messages in the queue are acknowledged: Signal does not send them
        // again, so answer them before closing the database.
        await inbound.idle();
        // Deliver the analytics events and alerts still in flight.
        await Promise.all([umami.flush(), flushDebugLogs()]);

        // Close DB cleanly
        await mongodbDisconnect();

        process.exitCode = 0;
      } catch (error) {
        await logError("Signal", `Error during ${signal} shutdown`, error);
        process.exitCode = 1;
      }
      // The timer of the next notification run keeps the process alive. Leave
      // stdout a moment to flush, then exit.
      setTimeout(() => process.exit(), 1_000).unref();
    };

    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => {
        void shutdown(sig);
      });
    }

    // Start the bot by connecting to MongoDB
    await mongodbConnect();

    // Before the wait below, so that the probe can report a missing link.
    healthServer = startHealthServer(
      "Signal",
      healthPort("signal", process.env),
      {
        mongo: mongoProbe,
        signalSocket: () =>
          signalCli.isConnected
            ? { ok: true }
            : { ok: false, detail: "signal-cli WebSocket disconnected" },
        signalAccount: async () =>
          (await signalCli.isAccountLinked())
            ? { ok: true }
            : { ok: false, detail: "Signal account not linked to signal-cli" }
      }
    );

    const linked = await signalCli.waitUntilLinked(() => {
      void logWarning(
        "Signal",
        "Waiting for signal-cli and for the bot's account to be linked (see .env.template)"
      );
    });
    if (!linked) return;

    // Chats heard from since the bot started. Kept in memory only: people
    // without an account are not stored.
    const knownChats = new Set<string>();
    // Those already checked for an account stored under their phone number.
    const adoptedChats = new Set<string>();
    // Registered before connecting: messages queued while the bot was away
    // arrive as soon as the socket opens.
    signalCli.on("message", ({ envelope }: SignalEnvelopeMessage) => {
      const chatId = signalSenderId(envelope);
      const msgText = envelope.dataMessage?.message;
      if (chatId == null || msgText == null) return;
      if (envelope.sourceNumber === SIGNAL_PHONE_NUMBER) return;

      inbound.run(chatId, async () => {
        const isFirstMessage = !knownChats.has(chatId);
        // The number may be missing from a sender's first messages.
        if (envelope.sourceNumber && !adoptedChats.has(chatId)) {
          await adoptSignalAccountId(envelope);
          adoptedChats.add(chatId);
        }
        knownChats.add(chatId);
        if (msgText.trim() === "" && !isFirstMessage) return;

        const signalSession = new SignalSession(
          signalCli,
          SIGNAL_PHONE_NUMBER,
          chatId,
          "fr",
          new Date(envelope.timestamp ?? Date.now())
        );

        await handleIncomingMessage(signalSession, msgText, {
          errorContext: "Error processing command",
          isFirstMessage
        });
      });
    });

    await signalCli.connect();
    if (signalCli.isDisconnected) return;

    startDailyNotificationJobs(["Signal"], { signalCli: signalCli });

    console.log(`Signal: JOEL started successfully \u{2705}`);
  } catch (error) {
    await logError("Signal", "Failed to start Signal app", error);
    // Exit non-zero so the container's restart policy recovers, instead of
    // lingering as a half-started process (e.g. if the rest-api WebSocket was
    // not yet reachable on first connect).
    process.exit(1);
  }
})();
