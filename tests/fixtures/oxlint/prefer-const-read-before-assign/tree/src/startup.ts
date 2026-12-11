export function start(subscribe: (listener: () => void) => void): number {
  // The listener can run during subscribe, before the assignment below. As a const that early
  // read would throw in the temporal dead zone, so this binding has to stay a let.
  let started: number | undefined
  subscribe(() => console.log(started))
  started = Date.now()
  let total = started + 1
  return total
}
