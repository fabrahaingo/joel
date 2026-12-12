import { describe, it, expect, vi } from "vitest";
import { Telegraf } from "telegraf";
import { message } from "telegraf/filters";
import type { Update } from "telegraf/types";

import { createChatQueue } from "../utils/chatQueue.ts";

const textUpdate = (updateId: number, chatId: number, text: string) =>
  ({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: "private", first_name: "A" },
      from: { id: chatId, is_bot: false, first_name: "A" },
      text
    }
  }) as Update;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe("createChatQueue", () => {
  it("keeps a slow command from tripping Telegraf's handler timeout", async () => {
    const slow = deferred();
    const queue = createChatQueue(() => Promise.resolve());
    const bot = new Telegraf("123:TEST", { handlerTimeout: 50 });
    bot.botInfo = {
      id: 1,
      is_bot: true,
      first_name: "JOEL",
      username: "joel_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false
    } as typeof bot.botInfo;
    const caught = vi.fn();
    bot.catch(caught);
    bot.on(message("text"), (ctx) => {
      queue.run(ctx.chat.id.toString(), () => slow.promise);
    });

    await bot.handleUpdate(textUpdate(1, 42, "/search"));
    await new Promise((r) => setTimeout(r, 100));

    expect(caught).not.toHaveBeenCalled();
    slow.resolve();
  });

  it("runs one chat's tasks in order and other chats alongside", async () => {
    const queue = createChatQueue(() => Promise.resolve());
    const first = deferred();
    const order: string[] = [];

    queue.run("a", async () => {
      await first.promise;
      order.push("a1");
    });
    queue.run("a", () => {
      order.push("a2");
      return Promise.resolve();
    });
    queue.run("b", () => {
      order.push("b1");
      return Promise.resolve();
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(["b1"]);

    first.resolve();
    await queue.idle();
    expect(order).toEqual(["b1", "a1", "a2"]);
  });

  it("reports a failing task and keeps serving the chat", async () => {
    const onError = vi.fn(() => Promise.resolve());
    const queue = createChatQueue(onError);
    const ran = vi.fn(() => Promise.resolve());

    queue.run("a", () => Promise.reject(new Error("boom")));
    queue.run("a", ran);
    await queue.idle();

    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(ran).toHaveBeenCalledOnce();
    expect(queue.size()).toBe(0);
  });
});
