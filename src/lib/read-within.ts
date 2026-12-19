/**
 * `read`, given a signal for its request (pass it to the query's `.abortSignal()`) that is aborted at `ms`, or as soon
 * as `outer` is (already aborted included), so a stalled request stops holding a connection. With no answer by `ms`
 * this rejects: no answer is never an answer. The deadline is a timer as well as the signal, because a read that stalls
 * before its request goes out (an access-token refresh inside the client's fetch wrapper) is out of a signal's reach.
 *
 * `outer` aborting cancels the request only; the read then settles the way its client settles an aborted request
 * (PostgREST answers with an error), or at the deadline. A read that throws rejects with what it threw.
 */
export async function readWithin<P extends PromiseLike<unknown>>(
  read: (signal: AbortSignal) => P,
  outer: AbortSignal,
  ms: number,
): Promise<Awaited<P>> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (outer.aborted) controller.abort();
  else outer.addEventListener("abort", forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${ms} ms`));
    }, ms);
  });
  try {
    let pending: P | Promise<never>;
    try {
      pending = read(controller.signal);
    } catch (e) {
      pending = Promise.reject<never>(e);
    }
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener("abort", forward);
  }
}
