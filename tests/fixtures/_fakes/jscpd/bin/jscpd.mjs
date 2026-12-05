// A stand-in jscpd for report-parsing cases: it copies the case's reports/ into the output directory
// under the requested report name and exits with the code in reports/exit.
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
for (const ext of ['json', 'sarif']) {
  copyFileSync(join('reports', `jscpd-report.${ext}`), join(value('-o'), `${value('--report-name')}.${ext}`))
}
process.exit(Number(readFileSync(join('reports', 'exit'), 'utf8')))
