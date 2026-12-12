import type { ServerMessage } from "whatsapp-api-js/types";

import { logWarning } from "./debugLogger.ts";

/**
 * Pick a printable fragment from any WhatsApp inbound message.
 * Returns `null` when there is nothing reasonably textual.
 */
export function textFromMessage(
  msg: ServerMessage | undefined | null
): string | null {
  // Meta can deliver a "messages" change whose `messages` array is empty; the
  // client library still indexes [0] and hands us `undefined`.
  if (msg == null) return null;

  // The library types mark each payload as present for its `type`, but Meta
  // delivers messages where it is missing (seen: "interactive" with no
  // `interactive` object), so every nested read is guarded.
  switch (msg.type) {
    //  Plain text
    case "text":
      return (msg.text as typeof msg.text | undefined)?.body ?? null;

    // Quick-reply buttons
    case "button":
      return (msg.button as typeof msg.button | undefined)?.text ?? null;

    //  Interactive replies (List, Reply-button, Flow)
    case "interactive": {
      const interactive = msg.interactive as typeof msg.interactive | undefined;
      let title: string | undefined;
      switch (interactive?.type) {
        case "list_reply":
          title = (
            interactive.list_reply as typeof interactive.list_reply | undefined
          )?.title;
          break;
        case "button_reply":
          title = (
            interactive.button_reply as
              typeof interactive.button_reply | undefined
          )?.title;
          break;
        /*
      case "nfm_reply": // Flow submission
        return (
          msg.interactive.nfm_reply.body ??
          msg.interactive.nfm_reply.response_json ??
          null);
        */
      }
      if (title != null) return title;
      if (interactive?.type !== "nfm_reply") {
        void logWarning(
          "WhatsApp",
          `Interactive message without a readable reply (subtype: ${interactive?.type ?? "missing"})`
        );
      }
      return null;
    }

    /*  Catch-all for anything the API marks
         as unsupported or future types  */
    default:
      // Media, stickers, locations and future types: expected user behaviour,
      // not a fault.
      void logWarning("WhatsApp", `Unsupported message type: ${msg.type}`);
      return null;
  }
}
