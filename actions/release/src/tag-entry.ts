import {
  ACTION_INPUT,
  ACTION_OUTPUT,
  DEFAULT_GITHUB_API_URL,
  DEFAULT_WORKFLOW_PATH,
  DEFAULT_WORKFLOW_REF,
} from './constants.ts'
import {
  emitError,
  emitInfo,
  maskSecret,
  readActionInput,
  writeActionOutput,
} from './github-actions.ts'
import { runTag } from './tag.ts'

async function main(): Promise<void> {
  const githubToken = readActionInput(ACTION_INPUT.githubToken, { required: true })
  maskSecret(githubToken)
  const releases = await runTag(
    {
      publishedPackagesJson: readActionInput(ACTION_INPUT.publishedPackages, { required: true }),
      tagPlanJson: readActionInput(ACTION_INPUT.tagPlan, { required: true }),
      expectedCommit: readActionInput(ACTION_INPUT.expectedCommit, { required: true }),
      expectedRepository: readActionInput(ACTION_INPUT.expectedRepository, { required: true }),
      workflowPath: readActionInput(ACTION_INPUT.workflowPath, {
        defaultValue: DEFAULT_WORKFLOW_PATH,
      }),
      workflowRef: readActionInput(ACTION_INPUT.workflowRef, {
        defaultValue: DEFAULT_WORKFLOW_REF,
      }),
      githubToken,
    },
    {
      githubApiBaseUrl: process.env.GITHUB_API_URL ?? DEFAULT_GITHUB_API_URL,
      log: emitInfo,
    },
  )
  writeActionOutput(ACTION_OUTPUT.releases, JSON.stringify(releases))
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  emitError(message)
  process.exitCode = 1
})
