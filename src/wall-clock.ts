/**
 * A timeout measured on the wall clock. `setTimeout` counts a monotonic clock that stops while
 * the machine is suspended, so a one-hour wait that spans a two-and-a-half-hour sleep fires
 * two and a half hours late (an `agent_wait` that overran by 9,000 s). This re-checks
 * `Date.now()` every `tickMs` and fires on the first check past the deadline, which after a
 * resume is the first timer tick. Returns a cancel function.
 */
export function wallClockTimeout(ms: number, fn: () => void, tickMs = 1000): () => void {
  const deadline = Date.now() + ms;
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    const left = deadline - Date.now();
    if (left <= 0) {
      timer = undefined;
      fn();
      return;
    }
    timer = setTimeout(check, Math.min(left, tickMs));
  };
  timer = setTimeout(check, Math.min(ms, tickMs));
  return () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}
