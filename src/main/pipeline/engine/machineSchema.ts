/**
 * JSON Schema of a machine file (`aide/pipelines/*.json`), returned by the
 * `pipeline_schema` MCP tool for agents that author machines. Cross-step rules
 * (unique ids, references, loop targets, sessions) are checked by `pipeline_validate`.
 */

const CONDITION = { type: 'string', description: '"<ref> == <literal>" or "<ref> != <literal>", e.g. "outputs.review.verdict != \'accept\'". Refs: params.x, outputs.<step>.<field>, run.iteration (innermost loop around the condition), run.iterations.<loop id>.' }
const STEPS = { type: 'array', items: { $ref: '#/$defs/step' } }
const ID = { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_-]*$', description: 'Unique across the machine; used in outputs.<id>.' }

function cliField(enabledClis: string[] | undefined, description: string): Record<string, unknown> {
  if (!enabledClis) return { type: 'string', description }
  if (enabledClis.length === 0) {
    return { type: 'string', description: `${description} No headless CLIs are currently enabled in AIDE Settings.` }
  }
  return { type: 'string', enum: enabledClis, description: `${description} Enabled CLIs in this AIDE: ${enabledClis.map((id) => `"${id}"`).join(', ')}.` }
}

function buildAgentDef(enabledClis?: string[]) {
  return {
    type: 'object',
    required: ['type', 'id', 'summary', 'role', 'output'],
    properties: {
      type: { const: 'agent' },
      id: ID,
      summary: { type: 'string', description: 'One line telling the other agents what this step does.' },
      role: { type: 'string', description: 'Role file relative to the machine file, e.g. "roles/implementer.md".' },
      cli: cliField(enabledClis, 'CLI tool id; defaults to defaults.cli.'),
      model: { type: 'string' },
      effort: { type: 'string', description: 'Reasoning effort: Claude Code & Antigravity low|medium|high|xhigh|max; Codex low|medium|high|xhigh|max|ultra (per model); OpenCode 2 takes the model variant. Default: defaults.effort, else the CLI default.' },
      permissions: { enum: ['read-only', 'write'], description: 'Default write. Reviewers: read-only.' },
      session: { type: 'string', description: '"keep" (default: each visit continues this step\'s own session), "new" (fresh every visit), or "continue:<earlier agent step>".' },
      task: { type: 'string', description: 'Task text; may use {{params.x}} and {{outputs.step.field}}.' },
      inputs: {
        type: 'array',
        items: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              additionalProperties: false,
              required: ['ref'],
              properties: {
                ref: { type: 'string' },
                include: { type: 'array', items: { type: 'string' }, description: 'Globs over project-relative paths; only matching files are kept.' },
                exclude: { type: 'array', items: { type: 'string' }, description: 'Globs over project-relative paths; matching files are dropped.' }
              }
            }
          ]
        },
        description: 'References rendered into the prompt: params.x, outputs.<step>.<field>, run.diff, run.stagedDiff, run.changedFiles. The run.* file refs take path filters as { "ref": "run.diff", "exclude": ["Source/Scenarios/**/*.txt"] } (* within a segment, ** across, {a,b}; a pattern without / matches a file name anywhere). An input over 100,000 characters is saved to a file under the run directory and the prompt gets its path and a file list.'
      },
      output: { type: 'string', description: 'Output schema: a name from "schemas" or a built-in (implementerReport, reviewVerdict, commitPrep, commitReview).' },
      timeoutMin: { type: 'number' },
      lessons: { type: 'boolean', description: 'Opt in (or out) of project lessons from aide/memory/lessons.json for this step. Overrides defaults.lessons and machine-level lessons; default false.' },
      repeatIf: { ...CONDITION, description: `Inside a loop: when true, the loop starts its next iteration with this step's output as feedback. ${CONDITION.description}` },
      repeatLoop: { type: 'string', description: 'Id of the enclosing loop that repeatIf repeats; default the innermost.' },
      escalateIf: { ...CONDITION, description: `When true, the run waits for a decision from escalateTo. ${CONDITION.description}` },
      escalateMessage: { type: 'string' },
      escalateTo: { enum: ['agent', 'user'], description: 'Default agent: the Orchestrator of the plan when the plan lets it answer, the Strategist otherwise.' }
    }
  }
}

export function machineFileSchema(enabledClis?: string[]) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'AIDE pipeline machine',
    description: 'A tree of steps executed top to bottom. No jumps: control moves to the next step, into a block, or back to the start of an enclosing loop.',
    type: 'object',
    required: ['id', 'name', 'description', 'steps'],
    properties: {
      id: { type: 'string', description: 'Stable identifier, e.g. "code-feature".' },
      name: { type: 'string' },
      description: { type: 'string', description: 'For the orchestrator: when to use this machine, what it needs, what it produces.' },
      params: {
        type: 'object',
        description: 'Inputs the orchestrator must supply at start.',
        additionalProperties: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { enum: ['string', 'string[]', 'path', 'glob[]', 'number', 'boolean'] },
            description: { type: 'string' },
            required: { type: 'boolean', description: 'Default true.' }
          }
        }
      },
      engineVersion: { type: 'integer', description: 'The AIDE pipeline engine version this machine and its role files were written or last reviewed for (aide_guide(topic: "pipeline") names the current one). Starting a machine for an older engine is refused until it is reviewed and this is raised.' },
      lessons: { type: 'boolean', description: 'Opt this machine into project lessons from aide/memory/lessons.json. Default false.' },
      defaults: {
        type: 'object',
        properties: {
          cli: cliField(enabledClis, 'CLI tool id for agent steps without their own.'),
          model: { type: 'string' },
          effort: { type: 'string', description: 'Reasoning effort for agent steps without their own.' },
          timeoutMin: { type: 'number' },
          lessons: { type: 'boolean', description: 'Default project lessons opt-in for agent steps without their own lessons flag. Default false.' }
        }
      },
      schemas: { type: 'object', description: 'Named JSON Schemas for agent outputs. Codex steps need strict schemas (additionalProperties false, all properties required).' },
      steps: STEPS
    },
    $defs: {
      step: {
        oneOf: [
          { $ref: '#/$defs/agent' },
          {
            type: 'object',
            required: ['type', 'id', 'command'],
            properties: {
              type: { const: 'check' }, id: ID, summary: { type: 'string' },
              command: { type: 'string', description: 'Shell command run in the project root; success = exit code 0. May use {{params.x}} and {{outputs.step.field}}: each is one shell-quoted argument, a list becomes several arguments. A param that holds a whole command (e.g. "npm run test") goes in as {{raw params.x}}: inserted unquoted, allowed only for params.*. Inside a loop a failure repeats the loop with the output as feedback; outside any loop it stops the run for a decision.' },
              timeoutMin: { type: 'number' },
              repeatLoop: { type: 'string', description: 'Enclosing loop a failure repeats; default the innermost.' }
            }
          },
          {
            type: 'object',
            required: ['type', 'id', 'question'],
            properties: {
              type: { const: 'gate' }, id: ID, summary: { type: 'string' },
              question: { type: 'string' },
              to: { enum: ['agent', 'user'], description: 'Default agent: the Orchestrator of the plan when the plan lets it answer, the Strategist otherwise.' },
              repeatLoop: { type: 'string', description: 'Enclosing loop a rejection repeats; default the innermost. Outside any loop a rejection fails the run.' }
            }
          },
          {
            type: 'object',
            required: ['type', 'id', 'loop'],
            properties: {
              type: { const: 'repeat' }, id: ID, summary: { type: 'string' },
              loop: { type: 'string', description: 'Id of an enclosing loop to start over (like "continue"). Usually inside an "if".' },
              reason: { type: 'string', description: 'Shown to the agents of the next iteration, with the output of the step that ran before.' }
            }
          },
          {
            type: 'object',
            required: ['type', 'id', 'prep', 'review'],
            properties: {
              type: { const: 'commit' }, id: ID, summary: { type: 'string' },
              repo: { type: 'string', description: 'Id of the repo (git.repos in aide/config.json) this step commits in; may be a template of params, e.g. "{{params.repo}}". Required when the project has several repos.' },
              prep: { $ref: '#/$defs/agent', description: 'Agent that stages the change and outputs commitMessage + excluded (schema "commitPrep"). Usually session "continue:<implementer>".' },
              review: { enum: ['algorithmic', 'agent'] },
              reviewer: { type: 'object', required: ['role'], properties: { role: { type: 'string' }, cli: cliField(enabledClis, 'CLI tool id; defaults to defaults.cli.'), model: { type: 'string' }, effort: { type: 'string' }, timeoutMin: { type: 'number' } } },
              maxAttempts: { type: 'integer', minimum: 1, description: 'Prep → review attempts; default 3.' },
              onLimit: { enum: ['escalate', 'fail'], description: 'Default escalate.' }
            }
          },
          {
            type: 'object',
            required: ['type', 'id', 'maxIterations', 'steps'],
            properties: {
              type: { const: 'loop' }, id: ID, name: { type: 'string' }, summary: { type: 'string' },
              maxIterations: { type: 'integer', minimum: 1 },
              onLimit: { enum: ['escalate', 'fail'], description: 'Default escalate.' },
              steps: STEPS
            }
          },
          {
            type: 'object',
            required: ['type', 'id', 'steps'],
            properties: { type: { const: 'group' }, id: ID, name: { type: 'string' }, summary: { type: 'string' }, steps: STEPS }
          },
          {
            type: 'object',
            required: ['type', 'id', 'condition', 'then'],
            properties: { type: { const: 'if' }, id: ID, summary: { type: 'string' }, condition: CONDITION, then: STEPS, else: STEPS }
          }
        ]
      },
      agent: buildAgentDef(enabledClis)
    }
  }
}

export const MACHINE_FILE_SCHEMA = machineFileSchema()
