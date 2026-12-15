import {
  ACTION_INPUT,
  ACTION_OUTPUT,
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
import { runPublish } from './publish.ts'

async function main(): Promise<void> {
  const npmToken = readActionInput(ACTION_INPUT.npmToken)
  if (npmToken.length > 0) {
    maskSecret(npmToken)
  }
  const artifactDir = process.env.ARTIFACT_DIR?.trim() ?? ''
  if (artifactDir.length === 0) {
    throw new Error('Missing required ARTIFACT_DIR environment variable.')
  }
  const published = await runPublish(
    {
      artifactDir,
      expectedManifestSha256: readActionInput(ACTION_INPUT.expectedManifestSha256, {
        required: true,
      }),
      expectedPackagesJson: readActionInput(ACTION_INPUT.expectedPackages, { required: true }),
      expectedCommit: readActionInput(ACTION_INPUT.expectedCommit, { required: true }),
      expectedRepository: readActionInput(ACTION_INPUT.expectedRepository, { required: true }),
      npmToken,
      workflowPath: readActionInput(ACTION_INPUT.workflowPath, {
        defaultValue: DEFAULT_WORKFLOW_PATH,
      }),
      workflowRef: readActionInput(ACTION_INPUT.workflowRef, {
        defaultValue: DEFAULT_WORKFLOW_REF,
      }),
    },
    { log: emitInfo },
  )
  writeActionOutput(ACTION_OUTPUT.publishedPackages, JSON.stringify(published))
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  emitError(message)
  process.exitCode = 1
})
