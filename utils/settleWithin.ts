/**
 * Waits until `pending` is empty (promises remove themselves when they
 * settle, and new ones may be added meanwhile) or `timeoutMs` has elapsed.
 * The promises must never reject.
 */
export async function settleWithin(
  pending: Set<Promise<unknown>>,
  timeoutMs: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref();
  });
  const drained = (async () => {
    while (pending.size > 0) {
      await Promise.all(pending);
    }
  })();
  try {
    await Promise.race([drained, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
