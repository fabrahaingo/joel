import { ISession, IUser } from "../types.ts";
import { processMessage } from "../commands/Commands.ts";
import { logError } from "./debugLogger.ts";
import { triggerPendingNotifications } from "../commands/triggerPendingNotifications.ts";
import User from "../models/User.ts";
import { loadUser } from "../entities/Session.ts";

interface MessageWorkflowOptions {
  isReply?: boolean;
  errorContext?: string;
  /**
   * The chat's first message as far as the app knows. A sender without an
   * account is then welcomed if the message is empty or not understood.
   */
  isFirstMessage?: boolean;
}

/**
 * Standardized pipeline for processing a text message across messaging apps.
 * Handles telemetry, user loading, metrics update, and command dispatching.
 */
export async function handleIncomingMessage(
  session: ISession,
  text: string,
  options?: MessageWorkflowOptions
): Promise<void> {
  const { isReply, errorContext, isFirstMessage } = options ?? {};
  try {
    const trimmedText = text.trim();
    const filter = { messageApp: session.messageApp, chatId: session.chatId };
    // Any inbound reopens the 24h window: clear re-engagement state so a future
    // pending cycle starts fresh (reminder cadence + cap reset from here).
    const inboundReset = {
      lastEngagementAt: session.lastEngagementAt,
      status: "active" as const,
      waitingReengagement: false,
      reengagementReminderCount: 0
    };
    // The user lookup runs alongside the reset; the reset fields are applied
    // to what it returns, so the loaded user matches the stored one whichever
    // of the two the database ran first.
    const hasContent = trimmedText !== "" || isFirstMessage === true;
    const prefetchUser = hasContent && session.user == null;
    const [res, rawUsers] = await Promise.all([
      User.updateOne(filter, { $set: inboundReset }),
      prefetchUser ? User.find(filter).lean<IUser[]>() : null
    ]);
    session.log({
      event: "/message-received",
      payload: { has_account: res.modifiedCount > 0 }
    });

    if (isReply !== undefined) {
      session.isReply = isReply;
    }
    if (!hasContent) return;

    session.sendTypingAction();

    let user: IUser | null;
    if (rawUsers === null) {
      user = await session.loadUser();
    } else {
      user = await loadUser(
        session,
        rawUsers.map((raw) => User.hydrate({ ...raw, ...inboundReset }))
      );
      session.user = user;
    }

    if (user != null && user.pendingNotifications.length > 0) {
      await triggerPendingNotifications(session);
      await user.updateInteractionMetrics();
      return;
    }

    if (user == null)
      await processMessage(session, trimmedText, { isFirstMessage });
    else if (trimmedText !== "") await processMessage(session, trimmedText);

    if (user != null) await user.updateInteractionMetrics();
  } catch (error) {
    await logError(
      session.messageApp,
      errorContext ?? "Error processing inbound message",
      error
    );
  }
}
