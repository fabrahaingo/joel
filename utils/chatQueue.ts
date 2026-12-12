/**
 * Runs inbound-message handlers outside the bot framework's update loop.
 *
 * Telegraf polling awaits every update of a batch before fetching the next one,
 * and cuts a handler at `handlerTimeout` (90 s) while it keeps running. A slow
 * command would stall every chat, then raise a TimeoutError. Here a task is
 * queued and the caller returns at once: tasks of one chat run in arrival
 * order, chats run independently.
 */
export interface ChatQueue {
  run: (chatId: string, task: () => Promise<void>) => void;
  /** Resolves once every queued task has settled. */
  idle: () => Promise<void>;
  /** Chats with a task queued or running. */
  size: () => number;
}

export function createChatQueue(
  onError: (error: unknown) => Promise<void>
): ChatQueue {
  const tails = new Map<string, Promise<void>>();

  return {
    run: (chatId, task) => {
      const tail = (tails.get(chatId) ?? Promise.resolve())
        .then(task)
        .catch(async (error: unknown) => {
          await onError(error);
        })
        .catch(() => undefined)
        .finally(() => {
          if (tails.get(chatId) === tail) tails.delete(chatId);
        });
      tails.set(chatId, tail);
    },
    idle: async () => {
      while (tails.size > 0) await Promise.all(tails.values());
    },
    size: () => tails.size
  };
}
