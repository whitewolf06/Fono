/** Only a visible, active operation needs progress samples. A show refresh
 * rearms a paused poll, including when the previous read failed. */
export function createProgressPoll(
  active: () => boolean,
  refresh: () => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function sync() {
    if (!active()) {
      clearTimeout(timer);
      timer = undefined;
    } else if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        if (active()) void refresh().catch(() => {});
      }, 2000);
    }
  }
  return sync;
}
