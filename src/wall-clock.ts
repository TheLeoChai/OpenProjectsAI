/**
 * A timeout that ends at whichever comes first: `ms` of monotonic time or `ms` of wall time.
 *
 * `setTimeout` alone counts a monotonic clock that stops while the machine is suspended, so a
 * one-hour wait that spans a two-and-a-half-hour sleep fires that much late (an `agent_wait`
 * that overran by about 9,000 s). The wall clock alone is wrong the other way: a clock stepped
 * backwards (NTP, a manual change) would stretch the wait. So both run. The wall check re-reads
 * `Date.now()` every `tickMs`, which after a resume is the first timer tick. Returns a cancel
 * function; `fn` runs at most once.
 */
export function wallClockTimeout(ms: number, fn: () => void, tickMs = 1000): () => void {
  const deadline = Date.now() + ms;
  let wall: NodeJS.Timeout | undefined;
  let mono: NodeJS.Timeout | undefined;
  let done = false;
  const cancel = () => {
    done = true;
    if (wall) clearTimeout(wall);
    if (mono) clearTimeout(mono);
    wall = mono = undefined;
  };
  const fire = () => {
    if (done) return;
    cancel();
    fn();
  };
  const check = () => {
    const left = deadline - Date.now();
    if (left <= 0) return fire();
    wall = setTimeout(check, Math.min(left, tickMs));
  };
  wall = setTimeout(check, Math.min(ms, tickMs));
  mono = setTimeout(fire, ms);
  return cancel;
}
