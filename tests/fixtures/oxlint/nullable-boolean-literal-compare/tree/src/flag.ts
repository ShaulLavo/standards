export const enabled = (flag: boolean | null) => flag === true

export function start(run: () => Promise<void>) {
  run()
}
