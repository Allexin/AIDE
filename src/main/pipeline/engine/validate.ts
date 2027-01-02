import { STEP_TYPES, walkSteps, type AgentStep, type MachineDefinition, type Step } from '../../../shared/pipelineMachine'
import type { CheckModelAllowedResult } from '../../models/modelAllowlist'
import { commandRefs, parseCondition, templateRefs } from './expressions'
import { FILE_REFS } from './inputs'
import { resolveSchema, strictSchemaProblems } from './schema'
import { MachineTree, type TreeNode } from './tree'
import { ENGINE_VERSION, outdatedMachine } from './compat'

/**
 * Static validation of a machine definition (plan §2.4). Run on load, by
 * `pipeline_validate`, and before every start.
 */

export interface ValidationEnvironment {
  /** CLI ids that support headless runs. */
  headlessClis: string[]
  /** Subset of `headlessClis` currently enabled in AIDE Settings; when set, disabled CLIs fail validation. */
  enabledHeadlessClis?: string[]
  /** Whether `model` is allowed for `cli` under user-configured allowlists. */
  checkModelAllowed?(cli: string, model: string | undefined): CheckModelAllowedResult
  /** Whether a role file exists (path relative to the machine's directory). */
  roleExists(rolePath: string): boolean
}

function checkModel(
  cli: string | undefined,
  model: string | undefined,
  label: string,
  env: ValidationEnvironment,
  err: (m: string) => void
): void {
  if (!env.checkModelAllowed || !cli || !model?.trim()) return
  const result = env.checkModelAllowed(cli, model)
  if (!result.allowed) err(`${label}: ${result.reason}`)
}

function checkHeadlessCli(cli: string, label: string, env: ValidationEnvironment, err: (m: string) => void): void {
  if (!env.headlessClis.includes(cli)) {
    err(`${label}: CLI "${cli}" does not support headless runs.`)
    return
  }
  if (env.enabledHeadlessClis && !env.enabledHeadlessClis.includes(cli)) {
    const enabled = env.enabledHeadlessClis.length ? env.enabledHeadlessClis.join(', ') : 'none'
    err(`${label}: CLI "${cli}" is disabled in AIDE Settings (enabled headless CLIs: ${enabled}).`)
  }
}

export interface ValidationResult {
  errors: string[]
  warnings: string[]
}

const PARAM_TYPES = new Set(['string', 'string[]', 'path', 'glob[]', 'number', 'boolean'])

/** Effort levels each headless CLI accepts (Claude Code `--effort`; Codex `model_reasoning_effort`, the exact set depends on the model).
 *  `null`: any value — OpenCode's effort is the model variant, whose set is per model and checked by OpenCode at run time. */
const EFFORTS: Record<string, string[] | null> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'open-code': null,
  antigravity: ['low', 'medium', 'high', 'xhigh', 'max']
}

function checkEffort(effort: string | undefined, cli: string | undefined, where: string, err: (m: string) => void): void {
  if (effort === undefined || !cli) return
  const allowed = EFFORTS[cli]
  if (allowed === undefined) err(`${where}: "effort" is not supported for CLI "${cli}".`)
  else if (allowed && !allowed.includes(effort)) err(`${where}: effort "${effort}" is not one of ${allowed.join(', ')} for ${cli}.`)
}
const ID = /^[A-Za-z_][A-Za-z0-9_-]*$/

export function validateMachine(machine: MachineDefinition, env: ValidationEnvironment): ValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  const err = (message: string): void => { errors.push(message) }

  if (!machine || typeof machine !== 'object') return { errors: ['Machine definition must be an object.'], warnings }
  if ('nodes' in machine || 'edges' in machine) {
    return { errors: ['This is the old graph format ("nodes"/"edges"). Machines are now a tree of "steps" — see aide_guide(topic: "pipeline").'], warnings }
  }
  for (const field of ['id', 'name', 'description'] as const) {
    if (typeof machine[field] !== 'string' || !machine[field].trim()) err(`"${field}" is required.`)
  }
  if (!Array.isArray(machine.steps) || machine.steps.length === 0) return { errors: [...errors, '"steps" must be a non-empty array.'], warnings }
  if (machine.engineVersion !== undefined && (!Number.isInteger(machine.engineVersion) || machine.engineVersion < 1)) err('"engineVersion" must be a positive integer.')
  else if ((machine.engineVersion ?? 0) > ENGINE_VERSION) err(`"engineVersion" ${machine.engineVersion} is newer than this AIDE (engine ${ENGINE_VERSION}); update AIDE.`)
  else if (outdatedMachine(machine)) warnings.push(`Written for engine ${machine.engineVersion ?? '(not declared)'}; this AIDE runs engine ${ENGINE_VERSION}. pipeline_start lists what changed; review the machine and its roles, then set "engineVersion": ${ENGINE_VERSION}.`)
  if (machine.lessons !== undefined && typeof machine.lessons !== 'boolean') err('"lessons" must be a boolean.')
  if (machine.defaults?.lessons !== undefined && typeof machine.defaults.lessons !== 'boolean') err('"defaults.lessons" must be a boolean.')

  for (const [name, param] of Object.entries(machine.params ?? {})) {
    if (!PARAM_TYPES.has(param?.type)) err(`Param "${name}": unknown type "${param?.type}".`)
  }

  // Shapes first: the tree is only meaningful for well-formed steps.
  let shapeOk = true
  const checkList = (steps: unknown, where: string, allowEmpty = false): void => {
    if (!Array.isArray(steps)) { err(`${where}: must be an array of steps.`); shapeOk = false; return }
    if (!allowEmpty && steps.length === 0) err(`${where}: must contain at least one step.`)
    for (const step of steps) {
      const s = step as Partial<Step> | null
      if (!s || typeof s !== 'object') { err(`${where}: every step must be an object.`); shapeOk = false; continue }
      if (!STEP_TYPES.includes(s.type as Step['type'])) { err(`Step "${s.id ?? '?'}": unknown type "${s.type}". Known: ${STEP_TYPES.join(', ')}.`); shapeOk = false; continue }
      if (typeof s.id !== 'string') { err(`A step of type "${s.type}" has no "id".`); shapeOk = false }
      else if (!ID.test(s.id)) err(`Step "${s.id}": invalid "id" ("${s.id}") — use letters, digits, "_" and "-".`)
      const label = `Step "${s.id}"`
      if (s.type === 'loop' || s.type === 'group') checkList((s as { steps?: unknown }).steps, `${label} "steps"`)
      if (s.type === 'if') {
        checkList((s as { then?: unknown }).then, `${label} "then"`)
        if ((s as { else?: unknown }).else !== undefined) checkList((s as { else?: unknown }).else, `${label} "else"`, true)
      }
      if (s.type === 'commit') {
        const prep = (s as { prep?: Partial<Step> }).prep
        if (!prep || typeof prep !== 'object' || prep.type !== 'agent') { err(`${label}: "prep" must be an agent step (it stages the change and writes the message).`); shapeOk = false }
        else if (typeof prep.id !== 'string' || !ID.test(prep.id)) { err(`${label}: "prep" needs a valid "id".`); shapeOk = false }
      }
    }
  }
  checkList(machine.steps, '"steps"')
  if (!shapeOk) return { errors, warnings }

  const tree = new MachineTree(machine)
  for (const id of new Set(tree.duplicates)) err(`Step id "${id}" is used more than once.`)

  const defaultCli = machine.defaults?.cli
  const defaultModel = machine.defaults?.model
  if (machine.defaults?.effort !== undefined && defaultCli) checkEffort(machine.defaults.effort, defaultCli, '"defaults"', err)
  const defaultModelChecked = Boolean(defaultCli && defaultModel?.trim())
  if (defaultModelChecked) checkModel(defaultCli, defaultModel, '"defaults"', env, err)
  const nodeOf = (step: Step): TreeNode | undefined => step.type === 'agent' || step.type === 'check' || step.type === 'gate' || step.type === 'repeat' ? tree.leaves.get(step.id) : tree.blocks.get(step.id)

  walkSteps(machine.steps, (step) => {
    const node = nodeOf(step)
    if (!node) return
    const label = `Step "${step.id}"`
    const repeatable = tree.repeatable(node)

    const checkRepeat = (repeatIf: string | undefined, repeatLoop: string | undefined): void => {
      if (repeatIf !== undefined) checkCondition(repeatIf, `${label} "repeatIf"`)
      if ((repeatIf !== undefined || repeatLoop !== undefined) && repeatable.length === 0) err(`${label}: "repeatIf"/"repeatLoop" only work inside a loop.`)
      if (repeatLoop !== undefined && !tree.ancestors(node).some((b) => b.kind === 'loop' && b.id === repeatLoop)) err(`${label}: "repeatLoop" must name an enclosing loop ("${repeatLoop}" is not one).`)
    }
    const checkCondition = (condition: string, where: string): void => {
      const parsed = parseCondition(condition)
      if ('error' in parsed) err(`${where}: ${parsed.error}`)
      else validateRef(parsed.ref, machine, tree, node, where, err, warnings)
    }
    const checkTarget = (to: string | undefined, where: string): void => {
      if (to === undefined || to === 'agent' || to === 'user') return
      // The name of "agent" before engine 6; such a machine is outdated and says so already.
      if (to === 'orchestrator' && (machine.engineVersion ?? 0) < 6) return
      err(to === 'orchestrator' ? `${where}: "orchestrator" is now "agent" (engine 6).` : `${where}: must be "agent" or "user".`)
    }

    switch (step.type) {
      case 'agent':
        validateAgent(step, tree, node, machine, env, defaultCli, defaultModelChecked, err, warnings)
        checkRepeat(step.repeatIf, step.repeatLoop)
        if (step.escalateIf !== undefined) checkCondition(step.escalateIf, `${label} "escalateIf"`)
        checkTarget(step.escalateTo, `${label} "escalateTo"`)
        break
      case 'check':
        if (typeof step.command !== 'string' || !step.command.trim()) err(`${label}: "command" is required.`)
        else for (const { ref, raw } of commandRefs(step.command)) {
          // run.* values (diffs, file lists) are not command arguments.
          if (!/^(params|outputs)\./.test(ref)) err(`${label} command: "{{${ref}}}" — commands can only use params.* and outputs.* values.`)
          // Agent outputs are untrusted text: never insert them into the shell unquoted.
          else if (raw && !ref.startsWith('params.')) err(`${label} command: "{{raw ${ref}}}" — raw (unquoted) insertion is allowed only for params.*; use {{${ref}}} to pass an output as a quoted argument.`)
          else validateRef(ref, machine, tree, node, `${label} command`, err, warnings)
        }
        checkRepeat(undefined, step.repeatLoop)
        break
      case 'gate':
        if (typeof step.question !== 'string' || !step.question.trim()) err(`${label}: "question" is required.`)
        checkTarget(step.to, `${label} "to"`)
        checkRepeat(undefined, step.repeatLoop)
        break
      case 'repeat':
        if (typeof step.loop !== 'string' || !tree.ancestors(node).some((b) => b.kind === 'loop' && b.id === step.loop)) err(`${label}: "loop" must name an enclosing loop ("${step.loop ?? ''}" is not one).`)
        break
      case 'loop': {
        if (!Number.isInteger(step.maxIterations) || step.maxIterations < 1) err(`${label}: "maxIterations" must be a positive integer — every loop needs a bound.`)
        if (step.onLimit !== undefined && step.onLimit !== 'escalate' && step.onLimit !== 'fail') err(`${label}: "onLimit" must be "escalate" or "fail".`)
        const block = tree.blocks.get(step.id)!
        const repeats = tree.leavesIn(block).some((id) => {
          const leaf = tree.leaves.get(id)!.step
          return leaf.type === 'check' || leaf.type === 'gate' || leaf.type === 'repeat' || (leaf.type === 'agent' && leaf.repeatIf !== undefined)
        })
        if (!repeats) warnings.push(`${label}: nothing inside the loop can repeat it (no check, gate, repeat step or "repeatIf"), so it always runs once.`)
        break
      }
      case 'if':
        checkCondition(step.condition, `${label} "condition"`)
        break
      case 'commit': {
        const prepSchema = resolveSchema(step.prep.output, machine.schemas)
        const properties = (prepSchema?.properties ?? {}) as Record<string, unknown>
        if (prepSchema && (!('commitMessage' in properties) || !('excluded' in properties))) err(`${label}: its prep step "${step.prep.id}" must output "commitMessage" and "excluded" (use the built-in "commitPrep" schema).`)
        if (step.repo !== undefined) {
          // Whether the id exists is a run-start check: machines are project-agnostic.
          if (typeof step.repo !== 'string' || !step.repo.trim()) err(`${label}: "repo" must be a repo id or a template such as "{{params.repo}}".`)
          else for (const ref of templateRefs(step.repo)) {
            if (!ref.startsWith('params.')) err(`${label} "repo": "{{${ref}}}" — only params.* can be used, the repo is resolved when the run starts.`)
            else validateRef(ref, machine, tree, node, `${label} "repo"`, err, warnings)
          }
        }
        if (step.review !== 'algorithmic' && step.review !== 'agent') err(`${label}: "review" must be "algorithmic" or "agent".`)
        if (step.maxAttempts !== undefined && (!Number.isInteger(step.maxAttempts) || step.maxAttempts < 1)) err(`${label}: "maxAttempts" must be a positive integer.`)
        if (step.onLimit !== undefined && step.onLimit !== 'escalate' && step.onLimit !== 'fail') err(`${label}: "onLimit" must be "escalate" or "fail".`)
        if (step.review === 'agent') {
          if (!step.reviewer?.role) err(`${label}: "reviewer.role" is required for agent review.`)
          else if (!env.roleExists(step.reviewer.role)) err(`${label}: role file "${step.reviewer.role}" not found.`)
          const cli = step.reviewer?.cli ?? defaultCli
          if (!cli) err(`${label}: the reviewer has no "cli" and the machine has no default.`)
          else checkHeadlessCli(cli, label, env, err)
          checkEffort(step.reviewer?.effort ?? machine.defaults?.effort, cli, `${label} reviewer`, err)
          const reviewerModel = step.reviewer?.model ?? defaultModel
          const inheritedReviewerDefaults = defaultModelChecked && step.reviewer?.model === undefined && (step.reviewer?.cli === undefined || step.reviewer?.cli === defaultCli)
          if (!inheritedReviewerDefaults) checkModel(cli, reviewerModel, `${label} reviewer`, env, err)
        }
        break
      }
    }
  })

  return { errors, warnings }
}

function validateAgent(step: AgentStep, tree: MachineTree, node: TreeNode, machine: MachineDefinition, env: ValidationEnvironment, defaultCli: string | undefined, defaultModelChecked: boolean, err: (m: string) => void, warnings: string[]): void {
  const label = `Step "${step.id}"`
  if (!step.summary?.trim()) err(`${label}: "summary" is required — the other agents are told what it does.`)
  if (!step.role?.trim()) err(`${label}: "role" is required.`)
  else if (!env.roleExists(step.role)) err(`${label}: role file "${step.role}" not found.`)
  const cli = step.cli ?? defaultCli
  if (!cli) err(`${label}: no "cli" and the machine has no default.`)
  else checkHeadlessCli(cli, label, env, err)
  const model = step.model ?? machine.defaults?.model
  const inheritedDefaultPair = defaultModelChecked && step.model === undefined && (step.cli === undefined || step.cli === defaultCli)
  if (!inheritedDefaultPair) checkModel(cli, model, label, env, err)
  if (step.permissions && step.permissions !== 'read-only' && step.permissions !== 'write') err(`${label}: "permissions" must be "read-only" or "write".`)
  if (step.lessons !== undefined && typeof step.lessons !== 'boolean') err(`${label}: "lessons" must be a boolean.`)
  checkEffort(step.effort ?? machine.defaults?.effort, cli, label, err)
  if (!step.output) err(`${label}: "output" schema is required.`)
  else {
    const schema = resolveSchema(step.output, machine.schemas)
    if (!schema) err(`${label}: output schema "${step.output}" is not defined.`)
    else if (cli === 'codex') for (const problem of strictSchemaProblems(schema)) err(`${label}: schema "${step.output}" is not strict enough for Codex — ${problem}.`)
  }
  if (step.session && step.session !== 'keep' && step.session !== 'new') {
    const match = /^continue:(.+)$/.exec(step.session)
    const target = match ? tree.leaves.get(match[1]) : undefined
    if (!target || target.step.type !== 'agent') err(`${label}: "session" must be "keep", "new" or "continue:<agent step>".`)
    else {
      if ((target.step.cli ?? defaultCli) !== cli) err(`${label}: cannot continue a session of a different CLI.`)
      if (node.kind === 'leaf' && target.order >= node.order) err(`${label}: "continue:${target.id}" must name a step that runs earlier.`)
    }
  }
  for (const input of step.inputs ?? []) {
    if (typeof input === 'string') { validateRef(input, machine, tree, node, `${label} input`, err, warnings); continue }
    if (!input || typeof input !== 'object' || typeof input.ref !== 'string') { err(`${label}: an input must be a reference string or { "ref", "include"?, "exclude"? }.`); continue }
    validateRef(input.ref, machine, tree, node, `${label} input`, err, warnings)
    for (const key of ['include', 'exclude'] as const) {
      const globs = input[key]
      if (globs === undefined) continue
      if (!FILE_REFS.has(input.ref)) err(`${label} input "${input.ref}": "${key}" filters only ${[...FILE_REFS].join(', ')}.`)
      else if (!Array.isArray(globs) || !globs.every((g) => typeof g === 'string' && g.trim())) err(`${label} input "${input.ref}": "${key}" must be a list of globs.`)
    }
  }
  for (const ref of templateRefs(step.task ?? '')) validateRef(ref, machine, tree, node, `${label} task`, err, warnings)
}

const RUN_REFS = new Set(['diff', 'stagedDiff', 'changedFiles', 'iteration', 'iterations', 'id'])

function validateRef(ref: string, machine: MachineDefinition, tree: MachineTree, from: TreeNode, where: string, err: (m: string) => void, warnings: string[]): void {
  const [root, first, second] = String(ref).split('.')
  if (root === 'params') {
    if (!first || !machine.params?.[first]) err(`${where}: unknown param "${first ?? ''}".`)
  } else if (root === 'outputs') {
    const leaf = first ? tree.leaves.get(first) : undefined
    if (!leaf) { err(`${where}: unknown step "${first}" in "${ref}".`); return }
    if (second && leaf.step.type === 'agent') {
      const schema = resolveSchema(leaf.step.output, machine.schemas)
      const properties = (schema?.properties ?? {}) as Record<string, unknown>
      if (schema && !(second in properties)) err(`${where}: "${ref}" — "${second}" is not in the output schema of "${first}".`)
    }
    // Machines are project-agnostic: whether commits are skipped is only known when a run starts.
    if (leaf.parent.kind === 'commit' && leaf.step.type === 'agent' && from.parent !== leaf.parent) {
      warnings.push(`${where}: "${ref}" is the output of the commit prep step "${first}"; it is empty in a project where commit blocks are skipped (no git, or "git.commits": false).`)
    }
    if (from.kind === 'leaf' && leaf.order >= from.order && !sharesLoop(tree, leaf, from)) {
      warnings.push(`${where}: "${ref}" refers to a step that has not run yet at that point; it will be empty.`)
    }
  } else if (root === 'run') {
    if (!first || !RUN_REFS.has(first)) err(`${where}: unknown run value "${ref}". Known: ${[...RUN_REFS].map((r) => `run.${r}`).join(', ')}.`)
    else if (first === 'iterations') {
      const block = second ? tree.blocks.get(second) : undefined
      if (!block || (block.kind !== 'loop' && block.kind !== 'commit')) err(`${where}: "${ref}" — use run.iterations.<loop id> with the id of a loop or commit step.`)
    }
  } else err(`${where}: "${ref}" must start with params., outputs. or run.`)
}

function sharesLoop(tree: MachineTree, a: TreeNode, b: TreeNode): boolean {
  const loops = new Set(tree.repeatable(a))
  return tree.repeatable(b).some((block) => loops.has(block))
}
