import { describe, expect, it } from 'vitest'
import * as jsYaml from 'js-yaml'
import { BLOCK_SCALAR_HEADER, BLOCK_SCALAR_VALUE, isBlockScalarHeaderLine, LIST_BLOCK_SCALAR_HEADER, MAPPING_BLOCK_SCALAR_HEADER, repairYamlDoubleQuotedInvalidEscapes, repairYamlDoubleQuotedScalarInnerQuotes, repairYamlDuplicateKeys, repairYamlFreeTextScalars, repairYamlIndentation, repairYamlInlineKeys, repairYamlInlineSequenceParents, repairYamlListDashSpace, repairYamlMappingKeyColonSpace, repairYamlNestedMappingChildren, repairYamlPlainScalarColons, repairYamlQuotedScalarFragments, repairYamlReservedIndicatorScalars, repairYamlSequenceEntryIndent, repairYamlSequenceItemPrimaryKeys, repairYamlTypeUnionScalars, repairYamlUnclosedQuotes, repairYamlWrappedPlainListScalars, stripCodeFences } from '../yamlRepair'

describe.concurrent('repairYamlListDashSpace', () => {
  it.each([
    ['correctly formatted list items', ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"'].join('\n')],
    ['top-level mapping keys', ['file_count: 2', 'files:', '  - path: a.ts'].join('\n')],
  ])('passes through %s unchanged', (_, yaml) => {
    expect(repairYamlListDashSpace(yaml)).toBe(yaml)
  })

  it.each([
    [
      'first list item with parent key',
      ['questions:', '  -id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"'].join('\n'),
    ],
    [
      'any field name, not just id',
      ['  -phase: Foundation', '  -question: "What?"', '  -rationale: "Because"', '  -path: server/app.ts'].join('\n'),
      ['  - phase: Foundation', '  - question: "What?"', '  - rationale: "Because"', '  - path: server/app.ts'].join('\n'),
    ],
    [
      'mixed correct and incorrect items',
      ['questions:', '  -id: Q01', '    phase: Foundation', '  - id: Q02', '    phase: Structure'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '  - id: Q02', '    phase: Structure'].join('\n'),
    ],
    [
      'top-level list with missing dash space',
      ['-id: Q01', '  phase: Foundation'].join('\n'),
      ['- id: Q01', '  phase: Foundation'].join('\n'),
    ],
  ])('inserts space after dash — %s', (_, input, expected) => {
    expect(repairYamlListDashSpace(input)).toBe(expected)
  })

  it('produces valid YAML after repair', () => {
    const input = ['questions:', '  -id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"', '  - id: Q02', '    phase: Structure', '    question: "What features are needed?"'].join('\n')
    const repaired = repairYamlListDashSpace(input)
    const parsed = jsYaml.load(repaired) as { questions: { id: string; phase: string; question: string }[] }
    expect(parsed.questions).toHaveLength(2)
    expect(parsed.questions[0]!.id).toBe('Q01')
    expect(parsed.questions[1]!.id).toBe('Q02')
  })
})

describe('repairYamlSequenceItemPrimaryKeys', () => {
  const options = {
    beads: {
      primaryKey: 'id',
      childKeys: ['title', 'description', 'contextGuidance', 'acceptanceCriteria', 'tests', 'testCommands'],
    },
    files: {
      primaryKey: 'path',
      childKeys: ['rationale', 'relevance', 'likely_action', 'content'],
    },
  } as const

  it.each(['|', '>', '|-', '>+2 # literal'])('preserves sequence block scalar %s under a configured parent', (header) => {
    const input = `beads:\n  - ${header}\n    - task-one\n      title: literal text\n  - task-two\n    title: repair this`
    const result = repairYamlSequenceItemPrimaryKeys(input, options)
    expect(result.yaml).toBe(input.replace('  - task-two', '  - id: task-two'))
    expect(result.repairs).toHaveLength(1)
  })

  it('repairs structured bead list items that emit a bare id before object fields', () => {
    const input = [
      'beads:',
      '  - id: config-schema-addition',
      '    title: Add config schema',
      '    testCommands:',
      '      - go test ./lib/config -run TestFolderConfiguration',
      '  - config-xml-json-marshalling',
      '    title: Implement XML/JSON unmarshalling',
      '    description: Handle conflict resolution config values.',
    ].join('\n')
    const expected = [
      'beads:',
      '  - id: config-schema-addition',
      '    title: Add config schema',
      '    testCommands:',
      '      - go test ./lib/config -run TestFolderConfiguration',
      '  - id: config-xml-json-marshalling',
      '    title: Implement XML/JSON unmarshalling',
      '    description: Handle conflict resolution config values.',
    ].join('\n')

    const result = repairYamlSequenceItemPrimaryKeys(input, options)

    expect(result.yaml).toBe(expected)
    expect(result.repairs).toEqual([
      { parentKey: 'beads', primaryKey: 'id', value: 'config-xml-json-marshalling', line: 6 },
    ])
    const parsed = jsYaml.load(result.yaml) as { beads: Array<{ id: string }> }
    expect(parsed.beads[1]?.id).toBe('config-xml-json-marshalling')
  })

  it('preserves quoted emitted values while moving them into the primary key', () => {
    const input = [
      'files:',
      '  - "src/app.ts"',
      '    rationale: App entry point.',
      '    relevance: high',
    ].join('\n')

    const result = repairYamlSequenceItemPrimaryKeys(input, options)

    expect(result.yaml).toBe([
      'files:',
      '  - path: "src/app.ts"',
      '    rationale: App entry point.',
      '    relevance: high',
    ].join('\n'))
    expect(result.repairs).toEqual([
      { parentKey: 'files', primaryKey: 'path', value: '"src/app.ts"', line: 2 },
    ])
  })

  it('does not modify scalar-only child lists even when entries are followed by field-like lines', () => {
    const input = [
      'beads:',
      '  - id: bead-1',
      '    contextGuidance:',
      '      patterns:',
      '        - keep-parser-local',
      '          title: This is still scalar-list content.',
      '      anti_patterns:',
      '        - invent-text',
      '    acceptanceCriteria:',
      '      - repair-formatting-only',
      '        title: This is not a bead item.',
      '    tests:',
      '      - parser-test',
      '        title: This is not a bead item.',
      '    testCommands:',
      '      - npm-test',
      '        title: This is not a bead item.',
    ].join('\n')

    const result = repairYamlSequenceItemPrimaryKeys(input, options)

    expect(result.yaml).toBe(input)
    expect(result.repairs).toEqual([])
  })

  it('does not repair ambiguous prose or entries without following object child fields', () => {
    const input = [
      'beads:',
      '  - Add config schema',
      '    title: Prose should not become an id.',
      '  - config-schema-addition',
      '  - another-entry',
      '    unknownField: Unknown child keys are not enough evidence.',
    ].join('\n')

    const result = repairYamlSequenceItemPrimaryKeys(input, options)

    expect(result.yaml).toBe(input)
    expect(result.repairs).toEqual([])
  })
})

describe.concurrent('repairYamlMappingKeyColonSpace', () => {
  it('inserts a missing space after simple mapping-key colons', () => {
    const input = [
      'schema_version:1',
      'artifact:interview',
      'questions:',
      '  - id:Q01',
      '    answer_type:free_text',
    ].join('\n')

    expect(repairYamlMappingKeyColonSpace(input)).toBe([
      'schema_version: 1',
      'artifact: interview',
      'questions:',
      '  - id: Q01',
      '    answer_type: free_text',
    ].join('\n'))
  })

  it('preserves valid mapping entries, block scalar bodies, and drive-like scalars', () => {
    const input = [
      'artifact: interview',
      'free_text: >-',
      '  artifact:interview is literal answer text',
      'paths:',
      '  - C:\\temp\\file.txt',
      '  - https://example.test/path',
    ].join('\n')

    expect(repairYamlMappingKeyColonSpace(input)).toBe(input)
  })

  it('produces YAML mappings instead of plain scalars after repair', () => {
    const repaired = repairYamlMappingKeyColonSpace([
      'artifact:interview',
      'questions:',
      '  - id:Q01',
    ].join('\n'), {
      sequenceItemPrimaryKeys: {
        questions: { primaryKey: 'id', childKeys: ['phase'] },
      },
    })

    const parsed = jsYaml.load(repaired) as { artifact: string; questions: { id: string }[] }
    expect(parsed.artifact).toBe('interview')
    expect(parsed.questions[0]!.id).toBe('Q01')
  })

  it('preserves ambiguous colon-containing scalar list items', () => {
    const input = [
      'values:',
      '  - style:main',
      '  - package:version',
      '  - https://example.test/path',
      '  - C:\\temp\\file.txt',
    ].join('\n')

    expect(repairYamlMappingKeyColonSpace(input)).toBe(input)
  })
})

describe('repairYamlIndentation', () => {
  it.each([
    ['correctly indented YAML', ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"', '  - id: Q02', '    phase: Structure', '    question: "Which users should we support?"'].join('\n')],
    ['nested lists', ['items:', '  - id: Q01', '    tags:', '      - alpha', '      - beta', '    question: "Nested test?"'].join('\n')],
  ])('passes through %s unchanged', (_, yaml) => {
    expect(repairYamlIndentation(yaml)).toBe(yaml)
  })

  it.each([
    [
      '3-space indent to 4-space',
      ['questions:', '  - id: Q01', '   phase: Foundation', '   question: "What problem are we solving?"'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"'].join('\n'),
    ],
    [
      'mixed indent across multiple items',
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "First question?"', '  - id: Q02', '   phase: Structure', '   question: "Second question?"', '  - id: Q03', '     phase: Assembly', '     question: "Third question?"'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "First question?"', '  - id: Q02', '    phase: Structure', '    question: "Second question?"', '  - id: Q03', '    phase: Assembly', '    question: "Third question?"'].join('\n'),
    ],
    [
      'top-level list items',
      ['- id: Q01', ' phase: Foundation', ' question: "Top-level list?"'].join('\n'),
      ['- id: Q01', '  phase: Foundation', '  question: "Top-level list?"'].join('\n'),
    ],
  ])('normalizes %s', (_, input, expected) => {
    expect(repairYamlIndentation(input)).toBe(expected)
  })
})

describe('repairYamlNestedMappingChildren', () => {
  it.each(['[EPIC-1, US-1]', "['alpha', 'beta']", '{owner: model}', '[one, two,]', '["literal ]", {owner: "a } b"}]', "[don't]", "{name: Bob's}"])(
    'repairs unrelated nested mappings alongside closed YAML flow %s', (flow) => {
      const input = `parent:\nfirst: 1\nrefs: ${flow}`
      const expected = `parent:\n  first: 1\nrefs: ${flow}`

      expect(repairYamlNestedMappingChildren(input, { parent: ['first'] })).toBe(expected)
      expect(jsYaml.load(expected)).toEqual({ parent: { first: 1 }, refs: (jsYaml.load(`refs: ${flow}`) as { refs: unknown }).refs })
    },
  )

  it.each(['body: &anchor |', 'body: !!str |', '- body: &anchor |', 'body: "first', '- "first', '- &anchor |', '- ['])('preserves uncertain scalar text under %s', (header) => {
    const input = `${header}\n    parent:\n    answer: text${header.endsWith('first') ? '\nlast"' : ''}`

    expect(repairYamlNestedMappingChildren(input, { parent: ['answer'] })).toBe(input)
  })

  it.each(['- body: |', '-   body: |'])('resumes repairing sibling mappings after %s', (header) => {
    const indent = header.indexOf('body')
    const siblingIndent = ' '.repeat(indent)
    const bodyIndent = ' '.repeat(indent + 2)
    const input = `${header}\n${bodyIndent}literal\n# external comment\n${siblingIndent}parent:\n${siblingIndent}answer: text`
    const expected = `${header}\n${bodyIndent}literal\n# external comment\n${siblingIndent}parent:\n${bodyIndent}answer: text`

    expect(repairYamlNestedMappingChildren(input, { parent: ['answer'] })).toBe(expected)
    expect(jsYaml.load(expected)).toEqual([{ body: 'literal\n', parent: { answer: 'text' } }])
  })

  it.each(['body: |2', 'body: >-2', '- |2', '- body: |2'])('preserves parent/child-looking text under %s', (header) => {
    const input = `${header}\n    parent:\n    answer: text`

    expect(repairYamlNestedMappingChildren(input, { parent: ['answer'] })).toBe(input)
  })

  it.each(['|2', '|2-', '>-2', '|2 # note'])('moves the whole scalar under a repaired child with header %s', (header) => {
    const input = `parent:\nanswer: ${header}\n  first\n  # literal comment\n  answer: literal text\nnext: 9`
    const expected = `parent:\n  answer: ${header}\n    first\n    # literal comment\n    answer: literal text\nnext: 9`
    const repaired = repairYamlNestedMappingChildren(input, { parent: ['answer'] })

    expect(repaired).toBe(expected)
    expect(jsYaml.load(repaired)).toEqual({ parent: { answer: (jsYaml.load(input) as { answer: string }).answer }, next: 9 })
  })

  it('passes through valid nested mappings unchanged', () => {
    const yaml = [
      'generated_by:',
      '  winner_model: openai/gpt-5.4',
      '  generated_at: "2026-03-25T18:20:00Z"',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    expect(repairYamlNestedMappingChildren(yaml, {
      generated_by: ['winner_model', 'generated_at', 'canonicalization'],
    })).toBe(yaml)
  })

  it('repairs dedented known child keys under a bare wrapper key', () => {
    const input = [
      'generated_by:',
      'winner_model: openai/gpt-5.4',
      'generated_at: "2026-03-25T18:20:00Z"',
      'canonicalization: server_normalized',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    const expected = [
      'generated_by:',
      '  winner_model: openai/gpt-5.4',
      '  generated_at: "2026-03-25T18:20:00Z"',
      '  canonicalization: server_normalized',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    expect(repairYamlNestedMappingChildren(input, {
      generated_by: ['winner_model', 'generated_at', 'canonicalization'],
    })).toBe(expected)
  })

  it('stops before an unknown sibling mapping key', () => {
    const input = [
      'generated_by:',
      'winner_model: openai/gpt-5.4',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    const expected = [
      'generated_by:',
      '  winner_model: openai/gpt-5.4',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    expect(repairYamlNestedMappingChildren(input, {
      generated_by: ['winner_model', 'generated_at'],
    })).toBe(expected)
  })

  it('preserves block scalars and list continuations under repaired child keys', () => {
    const input = [
      'answer:',
      'skipped: false',
      'selected_option_ids:',
      '- opt1',
      '- opt2',
      'free_text: >-',
      '  Risk-first planning matters.',
      'answered_by: ai_skip',
      'answered_at: "2026-03-25T18:20:00Z"',
      'questions:',
      '  - id: Q01',
    ].join('\n')

    const repaired = repairYamlNestedMappingChildren(input, {
      answer: ['skipped', 'selected_option_ids', 'free_text', 'answered_by', 'answered_at'],
    })

    expect(repaired).toBe([
      'answer:',
      '  skipped: false',
      '  selected_option_ids:',
      '    - opt1',
      '    - opt2',
      '  free_text: >-',
      '    Risk-first planning matters.',
      '  answered_by: ai_skip',
      '  answered_at: "2026-03-25T18:20:00Z"',
      'questions:',
      '  - id: Q01',
    ].join('\n'))

    const parsed = jsYaml.load(repaired) as {
      answer: {
        skipped: boolean
        selected_option_ids: string[]
        free_text: string
        answered_by: string
        answered_at: string
      }
    }
    expect(parsed.answer.selected_option_ids).toEqual(['opt1', 'opt2'])
    expect(parsed.answer.free_text).toBe('Risk-first planning matters.')
  })

  it('does not guess unknown child keys into nested mappings', () => {
    const input = [
      'generated_by:',
      'winner_model: openai/gpt-5.4',
      'extra_field: not whitelisted',
    ].join('\n')

    const repaired = repairYamlNestedMappingChildren(input, {
      generated_by: ['winner_model', 'generated_at'],
    })

    expect(repaired).toBe([
      'generated_by:',
      '  winner_model: openai/gpt-5.4',
      'extra_field: not whitelisted',
    ].join('\n'))
  })
})

describe('stripCodeFences', () => {
  it.each([
    ['yaml', '```yaml\nquestions:\n  - id: Q01\n```', 'questions:\n  - id: Q01'],
    ['yml', '```yml\nkey: value\n```', 'key: value'],
    ['json', '```json\n{"key": "value"}\n```', '{"key": "value"}'],
    ['jsonl', '```jsonl\n{"a":1}\n{"b":2}\n```', '{"a":1}\n{"b":2}'],
    ['bare (no language tag)', '```\nquestions:\n  - id: Q01\n```', 'questions:\n  - id: Q01'],
    ['leading/trailing whitespace', '  \n```yaml\nquestions:\n  - id: Q01\n```  \n  ', 'questions:\n  - id: Q01'],
    ['internal indentation', '```yaml\nquestions:\n  - id: Q01\n    phase: foundation\n    question: "What?"\n```', 'questions:\n  - id: Q01\n    phase: foundation\n    question: "What?"'],
    ['uppercase language tag', '```JSON\n{"a":1}\n```', '{"a":1}'],
  ])('strips %s wrapper', (_tag, input, expected) => {
    expect(stripCodeFences(input)).toBe(expected)
  })

  it.each([
    ['no fences present', 'questions:\n  - id: Q01'],
    ['only opening fence', '```yaml\nquestions:\n  - id: Q01'],
    ['only closing fence', 'questions:\n  - id: Q01\n```'],
    ['fences mid-content', ['questions:', '  - id: Q01', '    question: "See this code:"', '```yaml', 'example: true', '```', '  - id: Q02'].join('\n')],
  ])('returns unchanged when %s', (_label, input) => {
    expect(stripCodeFences(input)).toBe(input)
  })
})

describe('repairYamlDoubleQuotedInvalidEscapes', () => {
  it('escapes invalid regex backslash sequences inside double-quoted scalars', () => {
    const input = [
      'testCommands:',
      '  - "git diff -- core/settings_model.go | grep -E \'^\\+(?!\\+\\+)\'"',
    ].join('\n')

    const expected = [
      'testCommands:',
      '  - "git diff -- core/settings_model.go | grep -E \'^\\\\+(?!\\\\+\\\\+)\'"',
    ].join('\n')

    const repaired = repairYamlDoubleQuotedInvalidEscapes(input)

    expect(repaired).toBe(expected)
    const parsed = jsYaml.load(repaired) as { testCommands: string[] }
    expect(parsed.testCommands).toEqual([
      'git diff -- core/settings_model.go | grep -E \'^\\+(?!\\+\\+)\'',
    ])
  })

  it('preserves grep alternation text while repairing its invalid YAML escape', () => {
    const input = [
      'required_commands:',
      '  - "grep -rn \'rgb\\|rgba\\|#[0-9a-fA-F]\' src/ --include=\'*.css\'"',
    ].join('\n')

    const repaired = repairYamlDoubleQuotedInvalidEscapes(input)

    expect(jsYaml.load(repaired)).toEqual({
      required_commands: ["grep -rn 'rgb\\|rgba\\|#[0-9a-fA-F]' src/ --include='*.css'"],
    })
  })

  it('preserves valid YAML escapes and quoted content that YAML already accepts', () => {
    const input = [
      'values:',
      '  newline: "line\\nnext"',
      '  escaped_quote: "say \\"yes\\""',
      '  escaped_slash: "C:\\\\temp"',
      '  hex: "\\x41"',
      '  unicode: "\\u0041"',
      '  folded: "first \\',
      '    second"',
    ].join('\n')

    expect(repairYamlDoubleQuotedInvalidEscapes(input)).toBe(input)
  })

  it('does not repair single-quoted strings, comments, or block scalar bodies', () => {
    const input = [
      'values:',
      "  single: '^\\+(?!\\+\\+)'",
      '  comment: ok # "^\\+(?!\\+\\+)"',
      '  block: |-',
      '    "^\\+(?!\\+\\+)"',
    ].join('\n')

    expect(repairYamlDoubleQuotedInvalidEscapes(input)).toBe(input)
  })

  it('recognizes a block scalar header with a trailing comment', () => {
    const input = [
      'pattern: "^\\+"',
      'command: |  # shell',
      '  grep -E "\\d+" file',
    ].join('\n')

    expect(repairYamlDoubleQuotedInvalidEscapes(input)).toBe([
      'pattern: "^\\\\+"',
      'command: |  # shell',
      '  grep -E "\\d+" file',
    ].join('\n'))
  })
})

describe('repairYamlDoubleQuotedScalarInnerQuotes', () => {
  it('escapes unescaped inner quotes inside one-line mapping scalars', () => {
    const input = [
      'answer:',
      '  free_text: "Errors include `origin: "date"`, `minimum`, and `maximum` metadata."',
    ].join('\n')

    const repaired = repairYamlDoubleQuotedScalarInnerQuotes(input)

    expect(repaired).toBe([
      'answer:',
      '  free_text: "Errors include `origin: \\"date\\"`, `minimum`, and `maximum` metadata."',
    ].join('\n'))
    const parsed = jsYaml.load(repaired) as { answer: { free_text: string } }
    expect(parsed.answer.free_text).toBe('Errors include `origin: "date"`, `minimum`, and `maximum` metadata.')
  })

  it('escapes unescaped inner quotes inside one-line list scalars', () => {
    const input = [
      'risks:',
      '  - "Error metadata includes `origin: "date"` and `maximum`."',
    ].join('\n')

    const repaired = repairYamlDoubleQuotedScalarInnerQuotes(input)
    const parsed = jsYaml.load(repaired) as { risks: string[] }

    expect(parsed.risks).toEqual(['Error metadata includes `origin: "date"` and `maximum`.'])
  })

  it('does not modify escaped quotes or block scalar bodies', () => {
    const input = [
      'answer:',
      '  free_text: "Errors include `origin: \\"date\\"`."',
      '  notes: |-',
      '    Errors include `origin: "date"`.',
    ].join('\n')

    expect(repairYamlDoubleQuotedScalarInnerQuotes(input)).toBe(input)
  })
})

describe('repairYamlDuplicateKeys', () => {
  it('removes consecutive exact duplicate key-value', () => {
    const input = [
      'files:',
      '  - path: server/workflow/executionEngine.ts',
      '    rationale: "The execution engine drives phase orchestration."',
      '    relevance: high',
      '    likely_action: modify',
      '    likely_action: modify',
      '    content_preview: |',
      '      class ExecutionEngine {',
      '      }',
    ].join('\n')

    const expected = [
      'files:',
      '  - path: server/workflow/executionEngine.ts',
      '    rationale: "The execution engine drives phase orchestration."',
      '    relevance: high',
      '    likely_action: modify',
      '    content_preview: |',
      '      class ExecutionEngine {',
      '      }',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe(expected)
    // Verify repaired output parses
    const parsed = jsYaml.load(repairYamlDuplicateKeys(input)) as { files: { likely_action?: string }[] }
    expect(parsed.files[0]!.likely_action).toBe('modify')
  })

  it('does NOT remove duplicate key with different values', () => {
    const input = [
      '    likely_action: modify',
      '    likely_action: read',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe(input)
  })

  it('removes duplicate mapping blocks together with their nested lines', () => {
    const input = [
      'questions:',
      '  - id: Q25',
      '    answer_type: single_choice',
      '    options:',
      '      - id: opt1',
      '        label: "Strict signatures, no allowlist"',
      '      - id: opt2',
      '        label: "Strict signatures with allowlist"',
      '      - id: opt3',
      '        label: "Conservative low-false-positive only"',
      '      - id: opt4',
      '        label: "Warn only, never block"',
      '    options:',
      '      - id: opt1',
      '        label: "Strict signatures, no allowlist"',
      '      - id: opt2',
      '        label: "Strict signatures with allowlist"',
      '      - id: opt3',
      '        label: "Conservative low-false-positive only"',
      '      - id: opt4',
      '        label: "Warn only, never block"',
    ].join('\n')

    const expected = [
      'questions:',
      '  - id: Q25',
      '    answer_type: single_choice',
      '    options:',
      '      - id: opt1',
      '        label: "Strict signatures, no allowlist"',
      '      - id: opt2',
      '        label: "Strict signatures with allowlist"',
      '      - id: opt3',
      '        label: "Conservative low-false-positive only"',
      '      - id: opt4',
      '        label: "Warn only, never block"',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe(expected)

    const parsed = jsYaml.load(repairYamlDuplicateKeys(input)) as {
      questions: Array<{ options?: Array<{ id: string; label: string }> }>
    }
    expect(parsed.questions[0]!.options).toHaveLength(4)
    expect(parsed.questions[0]!.options?.map((option) => option.id)).toEqual(['opt1', 'opt2', 'opt3', 'opt4'])
  })

  it('keeps duplicate-looking text inside a list block scalar with a colon comment', () => {
    const input = [
      'items:',
      '- |  # note: keep',
      '  x: 1',
      '  x: 1',
      '- other',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe(input)
  })

})

describe('repairYamlFreeTextScalars', () => {
  it.each([
    {
      label: 'begin with backticks',
      input: ['answer:', '  free_text: `language` comes from the file extension', '  answered_by: user'].join('\n'),
      expectedContains: 'free_text: "`language` comes from the file extension"',
      expectedValue: '`language` comes from the file extension',
      inputShouldThrow: true,
    },
    {
      label: 'containing colon-space',
      input: ['answer:', '  free_text: Log type: structured execution trace', '  answered_by: user'].join('\n'),
      expectedContains: 'free_text: "Log type: structured execution trace"',
      expectedValue: 'Log type: structured execution trace',
      inputShouldThrow: false,
    },
  ])('quotes plain free_text values that $label', ({ input, expectedContains, expectedValue, inputShouldThrow }) => {
    if (inputShouldThrow) expect(() => jsYaml.load(input)).toThrow()
    const repaired = repairYamlFreeTextScalars(input)
    expect(repaired).toContain(expectedContains)
    const parsed = jsYaml.load(repaired) as { answer: { free_text: string } }
    expect(parsed.answer.free_text).toBe(expectedValue)
  })

  it.each(['|some prose', '>some prose', '|2more prose', '>-more prose'])('quotes glued free_text value %s without changing its text', (value) => {
    const input = `answer:\n  free_text: ${value} # note\n  answered_by: user`
    const expected = `answer:\n  free_text: "${value}" # note\n  answered_by: user`

    expect(() => jsYaml.load(input)).toThrow()
    const repaired = repairYamlFreeTextScalars(input)
    expect(repaired).toBe(expected)
    expect(jsYaml.load(repaired)).toEqual({ answer: { free_text: value, answered_by: 'user' } })
    expect(repairYamlFreeTextScalars(repaired)).toBe(repaired)
  })

  it.each([
    ['|', 'prose: unchanged\n'],
    ['>', 'prose: unchanged\n'],
    ['|-', 'prose: unchanged'],
    ['>-', 'prose: unchanged'],
    ['|+', 'prose: unchanged\n'],
    ['>+', 'prose: unchanged\n'],
    ['|1', ' prose: unchanged\n'],
    ['|2', 'prose: unchanged\n'],
    ['>2', 'prose: unchanged\n'],
    ['|2-', 'prose: unchanged'],
    ['>-2', 'prose: unchanged'],
    ['| # note', 'prose: unchanged\n'],
    ['>+ # note', 'prose: unchanged\n'],
  ])('preserves valid free_text block header %s', (header, expectedValue) => {
    const input = `answer:\n  free_text: ${header}\n    prose: unchanged\n  answered_by: user`
    expect(repairYamlFreeTextScalars(input)).toBe(input)
    expect(jsYaml.load(input)).toEqual({ answer: { free_text: expectedValue, answered_by: 'user' } })
  })

  it('preserves block-scalar free_text values unchanged', () => {
    const input = [
      'answer:',
      '  free_text: |-',
      '    `language` comes from the file extension',
      '    log type: structured execution trace',
      '  answered_by: user',
    ].join('\n')

    expect(repairYamlFreeTextScalars(input)).toBe(input)
  })

  it('converts unindented free_text block-scalar bodies without changing text', () => {
    const input = [
      'answer:',
      '  skipped: false',
      '  free_text: >-',
      '  Hard privacy constraints: keep data local.',
      '  Never store raw context across restarts.',
      '    answered_by: ai_skip',
      '    answered_at: "2026-05-21T09:15:00.000Z"',
    ].join('\n')

    const repaired = repairYamlFreeTextScalars(input)
    expect(repaired).toBe([
      'answer:',
      '  skipped: false',
      '  free_text: >-',
      '    Hard privacy constraints: keep data local.',
      '    Never store raw context across restarts.',
      '  answered_by: ai_skip',
      '  answered_at: "2026-05-21T09:15:00.000Z"',
    ].join('\n'))

    const parsed = jsYaml.load(repaired) as { answer: { free_text: string; answered_by: string } }
    expect(parsed.answer.free_text).toBe('Hard privacy constraints: keep data local. Never store raw context across restarts.')
    expect(parsed.answer.answered_by).toBe('ai_skip')
  })

  it('converts multiline plain free_text values into block scalars', () => {
    const input = [
      'answer:',
      '  free_text: UI must fit current Settings modal, no pop-ups. Feature appears gated',
      '    by a beta flag. Target milestone: beta first, stable later.',
      '  answered_by: ai_skip',
    ].join('\n')

    const repaired = repairYamlFreeTextScalars(input)
    expect(repaired).toBe([
      'answer:',
      '  free_text: |-',
      '    UI must fit current Settings modal, no pop-ups. Feature appears gated',
      '    by a beta flag. Target milestone: beta first, stable later.',
      '  answered_by: ai_skip',
    ].join('\n'))

    const parsed = jsYaml.load(repaired) as { answer: { free_text: string } }
    expect(parsed.answer.free_text).toBe('UI must fit current Settings modal, no pop-ups. Feature appears gated\nby a beta flag. Target milestone: beta first, stable later.')
  })

  it('converts malformed multiline single-quoted free_text values into block scalars', () => {
    const input = [
      'answer:',
      "  free_text: 'No human approval checkpoint. Strategy generation and validation should",
      '    happen automatically between PRD approval and bead drafting. This follows the',
      '    user\'s non-goal of "Add human approval step" and keeps the phase deterministic.\'',
      '  answered_by: ai_skip',
    ].join('\n')

    const repaired = repairYamlFreeTextScalars(input)
    expect(repaired).toContain('free_text: |-')

    const parsed = jsYaml.load(repaired) as { answer: { free_text: string; answered_by: string } }
    expect(parsed.answer.free_text).toContain('No human approval checkpoint.')
    expect(parsed.answer.free_text).toContain('user\'s non-goal of "Add human approval step"')
    expect(parsed.answer.free_text.startsWith("'")).toBe(false)
    expect(parsed.answer.free_text.endsWith("'")).toBe(false)
    expect(parsed.answer.answered_by).toBe('ai_skip')
  })
})

describe('repaired scalars keep their trailing comment out of the value', () => {
  it.each([
    [
      'a free_text answer',
      'free_text: answer # reviewer note',
      'free_text: "answer" # reviewer note',
    ],
    [
      'a free_text answer with inner double quotes',
      'free_text: he said "hi" # reviewer note',
      'free_text: "he said \\"hi\\"" # reviewer note',
    ],
  ])('splits the comment off %s', (_label, input, expected) => {
    expect(repairYamlFreeTextScalars(input)).toBe(expected)
  })

  it.each([
    ['a mapping value', 'summary: outcome: green # note', 'summary: "outcome: green" # note'],
    ['a list scalar', '  - EPIC-1: covered # done', '  - "EPIC-1: covered" # done'],
  ])('splits the comment off %s', (_label, input, expected) => {
    expect(repairYamlPlainScalarColons(input)).toBe(expected)
  })

  it('keeps a hash inside quotes as part of the value', () => {
    expect(repairYamlFreeTextScalars("free_text: it said 'hi # there'"))
      .toBe('free_text: "it said \'hi # there\'"')
  })

  it('leaves a value that is only a comment alone', () => {
    expect(repairYamlFreeTextScalars('free_text: # only a comment')).toBe('free_text: # only a comment')
  })

  it('stops quoting a value whose colon-space lives in the comment', () => {
    expect(repairYamlPlainScalarColons('summary: plain # note: thing')).toBe('summary: plain # note: thing')
  })
})

describe('repairYamlQuotedScalarFragments', () => {
  it('repairs list scalars with a leading quoted fragment and trailing text', () => {
    const input = [
      'acceptanceCriteria:',
      "  - 'pink' is accepted as a valid theme value in UIState.",
    ].join('\n')

    const repaired = repairYamlQuotedScalarFragments(input)
    expect(repaired).toBe([
      'acceptanceCriteria:',
      '  - "\'pink\' is accepted as a valid theme value in UIState."',
    ].join('\n'))

    const parsed = jsYaml.load(repaired) as { acceptanceCriteria: string[] }
    expect(parsed.acceptanceCriteria).toEqual([
      '\'pink\' is accepted as a valid theme value in UIState.',
    ])
  })

  it('repairs mapping values with the same malformed quoted-fragment pattern', () => {
    const input = 'description: "pink" remains a supported theme in UIState.'
    const repaired = repairYamlQuotedScalarFragments(input)

    expect(repaired).toBe('description: "\\"pink\\" remains a supported theme in UIState."')

    const parsed = jsYaml.load(repaired) as { description: string }
    expect(parsed.description).toBe('"pink" remains a supported theme in UIState.')
  })

  it('repairs doubled single-quote scalar wrappers without inventing text', () => {
    const input = [
      'api_contracts:',
      "  - ''Response includes Content-Disposition: attachment; filename=synonyms.json''",
      "  - ''Dry-run errors include line: column metadata",
    ].join('\n')

    const repaired = repairYamlQuotedScalarFragments(input)
    const parsed = jsYaml.load(repaired) as { api_contracts: string[] }

    expect(parsed.api_contracts).toEqual([
      'Response includes Content-Disposition: attachment; filename=synonyms.json',
      'Dry-run errors include line: column metadata',
    ])
  })

  it('preserves inner quotes and trailing comments when wrapping the full scalar', () => {
    const input = 'description: "pink" remains the "marketing" label in UIState. # preserve comment'
    const repaired = repairYamlQuotedScalarFragments(input)

    expect(repaired).toBe('description: "\\"pink\\" remains the \\"marketing\\" label in UIState." # preserve comment')

    const parsed = jsYaml.load(repaired) as { description: string }
    expect(parsed.description).toBe('"pink" remains the "marketing" label in UIState.')
  })

  it('leaves already-valid fully quoted scalars unchanged', () => {
    const input = 'description: "\'pink\' is accepted as a valid theme value in UIState."'
    expect(repairYamlQuotedScalarFragments(input)).toBe(input)
  })

  it('unquotes block-scalar indicators when deeper-indented continuation lines follow', () => {
    const input = [
      'beads:',
      '  - id: bead-1',
      '    description: "|-"',
      '      Edit ui/src/scss/_vars.scss and replace the default token.',
      '      Preserve the emitted body text exactly.',
      '    contextGuidance:',
      '      patterns:',
      '        - Keep parser repairs text-preserving.',
      '      anti_patterns:',
      '        - Do not invent missing fields.',
    ].join('\n')

    const repaired = repairYamlQuotedScalarFragments(input)
    expect(repaired).toBe([
      'beads:',
      '  - id: bead-1',
      '    description: |-',
      '      Edit ui/src/scss/_vars.scss and replace the default token.',
      '      Preserve the emitted body text exactly.',
      '    contextGuidance:',
      '      patterns:',
      '        - Keep parser repairs text-preserving.',
      '      anti_patterns:',
      '        - Do not invent missing fields.',
    ].join('\n'))

    const parsed = jsYaml.load(repaired) as {
      beads: Array<{ description: string }>
    }
    expect(parsed.beads[0]?.description).toBe([
      'Edit ui/src/scss/_vars.scss and replace the default token.',
      'Preserve the emitted body text exactly.',
    ].join('\n'))
  })

  it('leaves quoted block-scalar indicators unchanged when no deeper continuation lines follow', () => {
    const input = [
      'description: "|-"',
      'contextGuidance: keep-literal',
    ].join('\n')

    expect(repairYamlQuotedScalarFragments(input)).toBe(input)
  })
})

describe('repairYamlWrappedPlainListScalars', () => {
  it('folds the exact wrapped descriptor criterion without changing its text', () => {
    const input = [
      'acceptance_criteria:',
      '  - `Object.getOwnPropertyDescriptor(fn, approvedProperty)` reports `writable: false`, `enumerable: false`, and',
      '    `configurable: false`.',
      '  - Existing validation behavior remains unchanged.',
    ].join('\n')

    const repaired = repairYamlWrappedPlainListScalars(input)
    const parsed = jsYaml.load(repaired) as { acceptance_criteria: string[] }

    expect(repaired).toContain('  - >-\n    `Object.getOwnPropertyDescriptor')
    expect(parsed.acceptance_criteria).toEqual([
      '`Object.getOwnPropertyDescriptor(fn, approvedProperty)` reports `writable: false`, `enumerable: false`, and `configurable: false`.',
      'Existing validation behavior remains unchanged.',
    ])
  })

  it.each([
    [
      'mapping-shaped list entries',
      ['items:', '  - label: current', '    detail: retained'].join('\n'),
    ],
    [
      'structural continuations',
      ['items:', '  - prose reports value: false', '    detail: retained'].join('\n'),
    ],
    [
      'single-line colon prose',
      ['items:', '  - prose reports value: false', '  - another item'].join('\n'),
    ],
  ])('leaves %s unchanged when folding would be ambiguous', (_, input) => {
    expect(repairYamlWrappedPlainListScalars(input)).toBe(input)
  })

  it.each(['|', '|-', '>'])('does not fold dash prose inside a %s block scalar', (header) => {
    const input = [
      'parent:',
      `  body: ${header}`,
      '    - prose reports value: false, and',
      '      continued line here',
      '  answer: text',
    ].join('\n')

    expect(repairYamlWrappedPlainListScalars(input)).toBe(input)
  })
})

describe('repairYamlPlainScalarColons', () => {
  it.each([
    ['YAML without colon-space in values', ['file_count: 2', 'files:', '  - path: src/app.ts', '    rationale: Entry point for the app.', '    relevance: high'].join('\n')],
    ['already-quoted values', 'key: "hello world: foo bar"'],
  ])('passes through %s unchanged', (_, yaml) => {
    expect(repairYamlPlainScalarColons(yaml)).toBe(yaml)
  })

  it.each([
    ['containing colon-space', 'key: hello world: foo bar', 'key: "hello world: foo bar"'],
    ['ending with colon', 'key: hello world:', 'key: "hello world:"'],
  ])('quotes plain scalar values %s', (_, input, expected) => {
    expect(repairYamlPlainScalarColons(input)).toBe(expected)
  })

  it('escapes double quotes in values being wrapped', () => {
    expect(repairYamlPlainScalarColons('key: value with "quotes" and: colons')).toBe('key: "value with \\"quotes\\" and: colons"')
  })

  it('repairs list item first key with colon in value', () => {
    const yaml = ['files:', '  - path: server/machines/ticketMachine.ts', '    rationale: Many rules are state-machine rules: completion truth gates, non-completion for idle.', '    relevance: high'].join('\n')
    const repaired = repairYamlPlainScalarColons(yaml)
    expect(repaired).toContain('"Many rules are state-machine rules: completion truth gates, non-completion for idle."')
    const parsed = jsYaml.load(repaired) as { files: { rationale?: string }[] }
    expect(parsed.files[0]!.rationale).toBe('Many rules are state-machine rules: completion truth gates, non-completion for idle.')
  })

  it('repairs multi-entry list with colon-in-scalar rationale and block scalars', () => {
    const yaml = [
      'file_count: 2',
      'files:',
      '  - path: server/sse/broadcaster.ts',
      '    relevance: high',
      '    likely_action: modify',
      '    rationale: This is the live-stream backbone, and the ticket expands its responsibilities. The key symbols are broadcast(), getEventsSince(), cleanup().',
      '    content_preview: |',
      '      class SSEBroadcaster {',
      '        broadcast(): void',
      '      }',
      '  - path: server/machines/ticketMachine.ts',
      '    relevance: high',
      '    likely_action: modify',
      "    rationale: Many of the ticket's correctness rules are state-machine rules: completion truth gates, non-completion for idle/paused/interrupted, stop reasons, and authoritative transition sources.",
      '    content_preview: |',
      '      export const ticketMachine = setup({',
      '        types: { context: {} as TicketContext }',
      '      })',
    ].join('\n')
    const repaired = repairYamlPlainScalarColons(yaml)
    const parsed = jsYaml.load(repaired) as { files: { path?: string; rationale?: string }[] }
    expect(parsed.files).toHaveLength(2)
    expect(parsed.files[0]!.path).toBe('server/sse/broadcaster.ts')
    expect(parsed.files[1]!.path).toBe('server/machines/ticketMachine.ts')
    expect(parsed.files[1]!.rationale).toContain('state-machine rules: completion truth gates')
  })

  it('preserves block scalar content with colons on continuation lines', () => {
    const yaml = ['files:', '  - path: src/app.ts', '    rationale: Simple rationale.', '    content_preview: |', '      export const foo: string = "bar"', '      type Config = { mode: "dev" | "prod" }', '    relevance: high'].join('\n')
    const repaired = repairYamlPlainScalarColons(yaml)
    const parsed = jsYaml.load(repaired) as { files: { content_preview?: string }[] }
    expect(parsed.files[0]!.content_preview).toContain('foo: string')
    expect(parsed.files[0]!.content_preview).toContain('mode: "dev"')
  })

  it('handles multiple entries with mixed colon/no-colon rationales', () => {
    const yaml = ['files:', '  - path: a.ts', '    rationale: Simple rationale without colons.', '  - path: b.ts', '    rationale: Complex rules: this has colons inside.', '  - path: c.ts', '    rationale: "Already quoted: safe."'].join('\n')
    const repaired = repairYamlPlainScalarColons(yaml)
    const parsed = jsYaml.load(repaired) as { files: { rationale?: string }[] }
    expect(parsed.files).toHaveLength(3)
    expect(parsed.files[0]!.rationale).toBe('Simple rationale without colons.')
    expect(parsed.files[1]!.rationale).toBe('Complex rules: this has colons inside.')
    expect(parsed.files[2]!.rationale).toBe('Already quoted: safe.')
  })

  it('quotes list-item scalar values containing colon-space', () => {
    const yaml = ['technical_requirements:', '  architecture_constraints:', '    - Must preserve deterministic workflow transitions and backward compatibility for all tickets in progress', '    - Persisted strategy artifact path: `.looptroop/tickets/<ticket-id>/test-strategy.yaml`', '    - Schema must support inheritance: epic-level properties with story-level overrides'].join('\n')
    const repaired = repairYamlPlainScalarColons(yaml)
    const parsed = jsYaml.load(repaired) as { technical_requirements: { architecture_constraints: string[] } }
    expect(parsed.technical_requirements.architecture_constraints[1]).toBe('Persisted strategy artifact path: `.looptroop/tickets/<ticket-id>/test-strategy.yaml`')
    expect(parsed.technical_requirements.architecture_constraints[2]).toBe('Schema must support inheritance: epic-level properties with story-level overrides')
  })

  it('quotes header-style list scalar values that YAML would otherwise parse as mappings', () => {
    const yaml = [
      'api_contracts:',
      '  - Content-Disposition: attachment; filename=synonyms.json',
      '  - X-Request-Id: required for diagnostics',
      'affected_items:',
      '  - item_type: bead',
      '    id: bead-1',
    ].join('\n')

    const repaired = repairYamlPlainScalarColons(yaml)
    const parsed = jsYaml.load(repaired) as {
      api_contracts: string[]
      affected_items: Array<{ item_type: string; id: string }>
    }

    expect(parsed.api_contracts).toEqual([
      'Content-Disposition: attachment; filename=synonyms.json',
      'X-Request-Id: required for diagnostics',
    ])
    expect(parsed.affected_items[0]).toEqual({ item_type: 'bead', id: 'bead-1' })
  })
})

describe('repairYamlReservedIndicatorScalars', () => {
  it.each([
    ['mapping value beginning with backticks', 'question: `repo_git_mutex` behavior?', 'question: "`repo_git_mutex` behavior?"'],
    ['mapping value beginning with @', 'owner: @loop-troop', 'owner: "@loop-troop"'],
    ['mapping value beginning with comma', 'owner: ,loop-troop', 'owner: ",loop-troop"'],
    ['mapping value beginning with closing bracket', 'owner: ]loop-troop', 'owner: "]loop-troop"'],
    ['mapping value beginning with closing brace', 'owner: }loop-troop', 'owner: "}loop-troop"'],
    ['list item beginning with backticks', '  - `UIState.theme` allows pink', '  - "`UIState.theme` allows pink"'],
    ['list item beginning with @', '  - @trace/span-id', '  - "@trace/span-id"'],
    ['list item beginning with comma', '  - ,trace/span-id', '  - ",trace/span-id"'],
    ['list item beginning with closing bracket', '  - ]trace/span-id', '  - "]trace/span-id"'],
    ['list item beginning with closing brace', '  - }trace/span-id', '  - "}trace/span-id"'],
  ])('quotes %s', (_, input, expected) => {
    expect(repairYamlReservedIndicatorScalars(input)).toBe(expected)
  })

  it('preserves parsed text for reserved-indicator mapping values and list items', () => {
    const yaml = [
      'technical_requirements:',
      '  data_model:',
      '    - `UIState.theme` allows `pink` as a valid value.',
      '  reliability_constraints:',
      '    - @trace/span-id must be propagated to logs.',
      'notes:',
      '  owner: @loop-troop',
      '  comma: ,value',
      '  bracket: ]value',
      '  brace: }value',
    ].join('\n')

    const repaired = repairYamlReservedIndicatorScalars(yaml)
    const parsed = jsYaml.load(repaired) as {
      technical_requirements: {
        data_model: string[]
        reliability_constraints: string[]
      }
      notes: {
        owner: string
        comma: string
        bracket: string
        brace: string
      }
    }

    expect(parsed.technical_requirements.data_model[0]).toBe('`UIState.theme` allows `pink` as a valid value.')
    expect(parsed.technical_requirements.reliability_constraints[0]).toBe('@trace/span-id must be propagated to logs.')
    expect(parsed.notes.owner).toBe('@loop-troop')
    expect(parsed.notes.comma).toBe(',value')
    expect(parsed.notes.bracket).toBe(']value')
    expect(parsed.notes.brace).toBe('}value')
  })

  it('passes through list-item mappings, already-quoted values, block scalars, and flow values unchanged', () => {
    const yaml = [
      'items:',
      '  - id: US-1',
      '    title: "@already-safe"',
      '    question: >-',
      '      `backticks` inside a block scalar stay unchanged.',
      '  - ["@a", "@b"]',
      'mapping:',
      '  owner: "@loop-troop"',
    ].join('\n')

    expect(repairYamlReservedIndicatorScalars(yaml)).toBe(yaml)
  })
})

describe('repairYamlSequenceEntryIndent', () => {
  it.each([
    ['correctly indented YAML', ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "What problem are we solving?"', '  - id: Q02', '    phase: Structure', '    question: "Which users should we support?"'].join('\n')],
    ['nested sequences', ['items:', '  - id: Q01', '    options:', '      - label: Yes', '      - label: No', '  - id: Q02', '    options:', '      - label: Alpha', '      - label: Beta'].join('\n')],
    ['block scalar content (not sequence entries)', ['items:', '  - id: Q01', '    question: |', '      - This is not a list entry', '      - Neither is this', '  - id: Q02', '    question: "Short"'].join('\n')],
  ])('passes through %s unchanged', (_, yaml) => {
    expect(repairYamlSequenceEntryIndent(yaml)).toBe(yaml)
  })

  it.each([
    [
      'dash indent drift after block scalar (LOO-19)',
      ['questions:', '- id: Q01', '    phase: foundation', '    question: >-', '        Who are the primary users or stakeholders', '        of this feature?', '  - id: Q02', '    phase: foundation', '    question: >-', '        What is the core problem?'].join('\n'),
      ['questions:', '- id: Q01', '    phase: foundation', '    question: >-', '        Who are the primary users or stakeholders', '        of this feature?', '- id: Q02', '    phase: foundation', '    question: >-', '        What is the core problem?'].join('\n'),
    ],
    [
      'drift in indented sequences',
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "First?"', '    - id: Q02', '    phase: Structure', '    question: "Second?"'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '    question: "First?"', '  - id: Q02', '    phase: Structure', '    question: "Second?"'].join('\n'),
    ],
    [
      'multiple top-level keys with separate sequences',
      ['questions:', '  - id: Q01', '    phase: Foundation', '   - id: Q02', '    phase: Structure', 'changes:', '  - type: modified', '    before: Q01', '   - type: added', '    before: null'].join('\n'),
      ['questions:', '  - id: Q01', '    phase: Foundation', '  - id: Q02', '    phase: Structure', 'changes:', '  - type: modified', '    before: Q01', '  - type: added', '    before: null'].join('\n'),
    ],
  ])('fixes %s', (_, input, expected) => {
    expect(repairYamlSequenceEntryIndent(input)).toBe(expected)
  })

  it('produces valid YAML after repairing LOO-19 pattern', () => {
    const input = ['questions:', '- id: Q01', '  phase: foundation', '  question: >-', '    Who are the primary users?', '  - id: Q02', '  phase: structure', '  question: "What are the main flows?"'].join('\n')
    const repaired = repairYamlSequenceEntryIndent(input)
    const parsed = jsYaml.load(repaired) as { questions: { id: string; phase: string }[] }
    expect(parsed.questions).toHaveLength(2)
    expect(parsed.questions[0]!.id).toBe('Q01')
    expect(parsed.questions[1]!.id).toBe('Q02')
  })
})

describe('repairYamlUnclosedQuotes', () => {
  it.each([
    ['properly closed quotes', ['questions:', '  - id: Q01', '    phase: foundation', '    question: "What problem are we solving?"', '  - id: Q02', '    phase: foundation', '    question: "Who are the users?"'].join('\n')],
    ['lines inside block scalars', ['  - id: Q01', '    question: >-', '      This has "unclosed quote inside block scalar', '  - id: Q02', '    question: "Next?"'].join('\n')],
    ['already-closed quotes', ['    question: "valid question?"', '    rationale: "some rationale"'].join('\n')],
  ])('does not modify %s', (_, yaml) => {
    expect(repairYamlUnclosedQuotes(yaml)).toBe(yaml)
  })

  it.each([
    [
      'next line is a list item',
      ['questions:', '  - id: Q04', '    phase: foundation', '    question: "Are there any constraints (e.g., compatibility, security)?', '  - id: Q05', '    phase: foundation', '    question: "Are there any non-goals?"'].join('\n'),
      ['questions:', '  - id: Q04', '    phase: foundation', '    question: "Are there any constraints (e.g., compatibility, security)?"', '  - id: Q05', '    phase: foundation', '    question: "Are there any non-goals?"'].join('\n'),
    ],
    [
      'next line is a sibling key',
      ['  - id: Q04', '    question: "Are there any constraints?', '    phase: foundation'].join('\n'),
      ['  - id: Q04', '    question: "Are there any constraints?"', '    phase: foundation'].join('\n'),
    ],
    [
      'at EOF',
      ['  - id: Q04', '    phase: foundation', '    question: "Are there any constraints?'].join('\n'),
      ['  - id: Q04', '    phase: foundation', '    question: "Are there any constraints?"'].join('\n'),
    ],
    [
      'on list item first key (- key: "value)',
      ['  - question: "What is the goal?', '  - question: "Who are users?"'].join('\n'),
      ['  - question: "What is the goal?"', '  - question: "Who are users?"'].join('\n'),
    ],
    [
      'on bare quoted list item',
      ['scope:', '  out_of_scope:', '    - "Integration with other helpers', 'technical_requirements:', '  architecture_constraints: []'].join('\n'),
      ['scope:', '  out_of_scope:', '    - "Integration with other helpers"', 'technical_requirements:', '  architecture_constraints: []'].join('\n'),
    ],
  ])('closes unclosed quote when %s', (_, input, expected) => {
    expect(repairYamlUnclosedQuotes(input)).toBe(expected)
  })

  it('handles escaped quotes correctly — does not count \\" as closing', () => {
    const input = ['  - id: Q01', '    question: "What does \\"scope\\" mean?', '  - id: Q02', '    question: "Next question?"'].join('\n')
    const repaired = repairYamlUnclosedQuotes(input)
    expect(repaired).toContain('    question: "What does \\"scope\\" mean?"')
  })

  it.each([
    [
      'single unclosed quote',
      ['questions:', '  - id: Q01', '    phase: foundation', '    question: "What is the primary goal?', '  - id: Q02', '    phase: structure', '    question: "What features are needed?"'].join('\n'),
      { count: 2, questions: [{ id: 'Q01', question: 'What is the primary goal?' }, { id: 'Q02', question: 'What features are needed?' }] },
    ],
    [
      'multiple unclosed quotes across items',
      ['questions:', '  - id: Q01', '    question: "First unclosed question?', '  - id: Q02', '    question: "Second unclosed question?', '  - id: Q03', '    question: "Third properly closed?"'].join('\n'),
      { count: 3, questions: [{ id: 'Q01', question: 'First unclosed question?' }, { id: 'Q02', question: 'Second unclosed question?' }, { id: 'Q03', question: 'Third properly closed?' }] },
    ],
  ])('repaired output parses correctly — %s', (_, input, expected) => {
    const repaired = repairYamlUnclosedQuotes(input)
    const parsed = jsYaml.load(repaired) as { questions: { id: string; question: string }[] }
    expect(parsed.questions).toHaveLength(expected.count)
    expected.questions.forEach((q: { id: string; question: string }, i: number) => {
      expect(parsed.questions[i]!.id).toBe(q.id)
      expect(parsed.questions[i]!.question).toBe(q.question)
    })
  })
})

describe('repairYamlInlineKeys', () => {
  const interviewNestedMappingChildren = {
    generated_by: ['winner_model', 'generated_at', 'canonicalization'],
    answer: ['skipped', 'selected_option_ids', 'free_text', 'answered_by', 'answered_at'],
    summary: ['goals', 'constraints', 'non_goals', 'final_free_form_answer'],
    approval: ['approved_by', 'approved_at'],
  } as const

  it.each([
    ['valid multi-line YAML', ['batch_number: 4', 'progress:', '  current: 4', '  total: 17', 'is_final_free_form: false'].join('\n')],
    ['blank lines and comments', ['# A comment', '', 'batch_number: 4', 'is_final_free_form: false'].join('\n')],
  ])('passes through %s unchanged', (_, yaml) => {
    expect(repairYamlInlineKeys(yaml)).toBe(yaml)
  })

  it.each([
    [
      'flat inline keys',
      'batch_number: 4 is_final_free_form: false ai_commentary: "text"',
      { batch_number: 4, is_final_free_form: false, ai_commentary: 'text' },
    ],
    [
      'nested inline keys (progress: current: total:)',
      'progress: current: 4 total: 17',
      { progress: { current: 4, total: 17 } },
    ],
    [
      'the exact reported error pattern',
      'batch_number: 4 progress: current: 4 total: 17 is_final_free_form: false',
      { batch_number: 4, progress: { current: 4, total: 17 }, is_final_free_form: false },
    ],
    [
      'boolean values before next key',
      'is_final_free_form: false ai_commentary: "Choosing questions"',
      { is_final_free_form: false, ai_commentary: 'Choosing questions' },
    ],
    [
      'list-item lines with inline keys',
      '  - id: Q01 phase: Foundation priority: critical',
      [{ id: 'Q01', phase: 'Foundation', priority: 'critical' }],
    ],
    [
      'list-item lines with a final free-text question',
      '  - id: Q01 phase: foundation question: What behavior should the API expose?',
      [{ id: 'Q01', phase: 'foundation', question: 'What behavior should the API expose?' }],
    ],
    [
      'mixed valid and inline lines',
      ['batch_number: 4', 'progress: current: 4 total: 17', 'is_final_free_form: false'].join('\n'),
      { batch_number: 4, progress: { current: 4, total: 17 }, is_final_free_form: false },
    ],
  ])('splits %s', (_, input, expected) => {
    expect(jsYaml.load(repairYamlInlineKeys(input))).toEqual(expected)
  })

  it('splits quote-aware same-line nested mapping children', () => {
    const input = 'generated_by: winner_model: "openai/gpt-5.3-codex" generated_at: "2026-04-30T15:29:00Z" canonicalization: server_normalized'

    expect(jsYaml.load(repairYamlInlineKeys(input, {
      nestedMappingChildren: interviewNestedMappingChildren,
    }))).toEqual({
      generated_by: {
        winner_model: 'openai/gpt-5.3-codex',
        generated_at: '2026-04-30T15:29:00Z',
        canonicalization: 'server_normalized',
      },
    })
  })

  it('splits nested inline sequences and mapping children without changing emitted values', () => {
    const input = [
      '  - id: "Q01" phase: "Foundation" prompt: "What problem are we solving?" source: compiled follow_up_round: null answer_type: single_choice options: - id: opt1 label: "Keep behavior" - id: opt2 label: "Change behavior" answer: skipped: false selected_option_ids: - opt1 free_text: \'\' answered_by: ai_skip answered_at: "2026-04-30T15:29:00Z"',
    ].join('\n')

    expect(jsYaml.load(repairYamlInlineKeys(input, {
      nestedMappingChildren: interviewNestedMappingChildren,
    }))).toEqual([{
      id: 'Q01',
      phase: 'Foundation',
      prompt: 'What problem are we solving?',
      source: 'compiled',
      follow_up_round: null,
      answer_type: 'single_choice',
      options: [
        { id: 'opt1', label: 'Keep behavior' },
        { id: 'opt2', label: 'Change behavior' },
      ],
      answer: {
        skipped: false,
        selected_option_ids: ['opt1'],
        free_text: '',
        answered_by: 'ai_skip',
        answered_at: '2026-04-30T15:29:00Z',
      },
    }])
  })

  it('splits same-line answer fields emitted by compact model YAML', () => {
    const repaired = repairYamlInlineKeys([
      'answered_by: ai_skip      answered_at: "2026-05-21T09:30:00.000Z"',
      'answer_type: free_text    options: []',
    ].join('\n'))

    expect(jsYaml.load(repaired)).toEqual({
      answered_by: 'ai_skip',
      answered_at: '2026-05-21T09:30:00.000Z',
      answer_type: 'free_text',
      options: [],
    })
  })

  it('preserves colon-bearing scalar IDs and URLs', () => {
    const input = [
      'actionId: manual-qa-submit:817fd50e-4f77-4b6d-bc09-18c9c4d89328',
      'callback: https://example.test/manual-qa:8443/result',
    ].join('\n')

    expect(repairYamlInlineKeys(input)).toBe(input)
    expect(jsYaml.load(repairYamlInlineKeys(input))).toEqual({
      actionId: 'manual-qa-submit:817fd50e-4f77-4b6d-bc09-18c9c4d89328',
      callback: 'https://example.test/manual-qa:8443/result',
    })
  })

  it.each([
    ['values with spaces', 'rationale: This is an important question about the project'],
    ['quoted values containing colons', 'rationale: "key: value style explanation"'],
    ['capitalized header-like scalar before a real key', 'rationale: HTTP Header: Content source: compiled'],
  ])('does not break %s', (_, input) => {
    expect(repairYamlInlineKeys(input)).toBe(input)
  })

  it('keeps lines with fewer than two colons byte for byte while still tracking block scalars', () => {
    const input = [
      'title: Plain value with trailing spaces   ',
      '  - item: one\t',
      'no colon at all',
      'description: |',
      '  key1: v1 key2: v2',
      'batch_number: 4 is_final_free_form: false',
    ].join('\n')

    expect(repairYamlInlineKeys(input)).toBe([
      'title: Plain value with trailing spaces   ',
      '  - item: one\t',
      'no colon at all',
      'description: |',
      '  key1: v1 key2: v2',
      'batch_number: 4',
      'is_final_free_form: false',
    ].join('\n'))
  })
})

describe('repairYamlInlineSequenceParents', () => {
  it('opens collection-like inline sequence parents onto the next line', () => {
    const input = 'questions: - id: Q01 phase: foundation question: What behavior should the API expose?'
    const repaired = repairYamlInlineSequenceParents(input)

    expect(repaired).toBe([
      'questions:',
      '  - id: Q01 phase: foundation question: What behavior should the API expose?',
    ].join('\n'))
  })

  it('leaves scalar-looking parent keys unchanged', () => {
    const input = 'status: - pending'
    expect(repairYamlInlineSequenceParents(input)).toBe(input)
  })
})

/**
 * Written before the parsers are refactored, not after.
 *
 * These two areas had no focused coverage, and both are due to be edited: the
 * union repair by the structured-output work, the duplicate-key repair by a
 * behavioural fix to its block-scalar skip. Some of what is asserted below is
 * current behaviour rather than desired behaviour, and is labelled where that
 * is so — the point is that changing it has to be a deliberate edit here.
 */
describe.concurrent('repairYamlTypeUnionScalars', () => {
  it.each([
    [
      'a quoted union as a mapping value',
      'type: "epic" | "user_story"',
      'type: "\\"epic\\" | \\"user_story\\""',
    ],
    [
      'a quoted union as a list item',
      ['scope:', '  - "unit" | "integration"'].join('\n'),
      ['scope:', '  - "\\"unit\\" | \\"integration\\""'].join('\n'),
    ],
    [
      'a union of more than two members',
      'type: "a" | "b" | "c"',
      'type: "\\"a\\" | \\"b\\" | \\"c\\""',
    ],
    [
      'bare, unquoted members',
      'type: epic | user_story',
      'type: "epic | user_story"',
    ],
    [
      'members carrying dots and subscripts',
      'type: a.b | c[0]',
      'type: "a.b | c[0]"',
    ],
    [
      'quoted members containing spaces',
      'type: "a b" | "c d"',
      'type: "\\"a b\\" | \\"c d\\""',
    ],
  ])('quotes %s', (_, input, expected) => {
    expect(repairYamlTypeUnionScalars(input)).toBe(expected)
  })

  it.each([
    [
      'a trailing comment',
      'type: "epic" | "user_story"  # pick one',
      'type: "\\"epic\\" | \\"user_story\\"" # pick one',
    ],
    [
      'a pipe inside the trailing comment',
      'type: "epic" | "user_story" # why | not',
      'type: "\\"epic\\" | \\"user_story\\"" # why | not',
    ],
  ])('preserves %s', (_, input, expected) => {
    expect(repairYamlTypeUnionScalars(input)).toBe(expected)
  })

  it.each([
    ['a single member with no pipe at all', 'type: "epic"'],
    ['a trailing pipe with nothing after it', 'type: "epic" |'],
    ['a genuine block scalar header', ['type: |', '  "epic" | "user_story"'].join('\n')],
    ['a union inside a block scalar body', ['body: |', '  type: "epic" | "user_story"', 'next: 1'].join('\n')],
  ])('leaves %s alone', (_, input) => {
    expect(repairYamlTypeUnionScalars(input)).toBe(input)
  })

  it('resumes repairing once a block scalar has closed', () => {
    // The block-scalar tracking is per-line state, so a repair that stopped
    // early here would silently skip the rest of the document.
    const input = ['body: |', '  text', 'type: "epic" | "user_story"'].join('\n')

    expect(repairYamlTypeUnionScalars(input)).toBe(
      ['body: |', '  text', 'type: "\\"epic\\" | \\"user_story\\""'].join('\n'),
    )
  })

  it('turns a document YAML rejects into one it accepts, with the text intact', () => {
    // This is the whole reason the repair exists: `|` after a quoted token
    // reads as a block-scalar indicator, so the original does not parse.
    const input = 'type: "epic" | "user_story"'

    expect(() => jsYaml.load(input)).toThrow()
    expect(jsYaml.load(repairYamlTypeUnionScalars(input))).toEqual({ type: '"epic" | "user_story"' })
  })
})

describe.concurrent('repairYamlDuplicateKeys — block scalars', () => {
  it.each(['[EPIC-1, US-1]', "['alpha', 'beta']", '{owner: model}', '[one, two,]', '["literal ]", {owner: "a } b"}]', "[don't]", "{name: Bob's}"])(
    'repairs unrelated duplicates alongside closed YAML flow %s', (flow) => {
      const input = `refs: ${flow}\na: 1\na: 1`
      const expected = `refs: ${flow}\na: 1`

      expect(repairYamlDuplicateKeys(input)).toBe(expected)
      expect(jsYaml.load(expected)).toEqual({ refs: (jsYaml.load(`refs: ${flow}`) as { refs: unknown }).refs, a: 1 })
    },
  )

  it.each(['a: 1', 'a:\n  x: 1', 'a: first\n  second'])(
    'preserves separator blanks outside identical non-block entries: %s', (entry) => {
      const input = `${entry}\n${entry}\n \n\nz: 9`
      const expected = `${entry}\n \n\nz: 9`

      expect(repairYamlDuplicateKeys(input)).toBe(expected)
      expect(() => jsYaml.load(expected)).not.toThrow()
    },
  )

  it('keeps differing trailing blanks inside nested terminal scalars', () => {
    const input = 'a:\n  text: |+\n    one\na:\n  text: |+\n    one\n\nz: 9'

    expect(repairYamlDuplicateKeys(input)).toBe(input)
    expect(() => jsYaml.load(input)).toThrow()
  })

  it('removes identical nested scalars without dropping their kept trailing blank', () => {
    const entry = 'a:\n  text: |+\n    one\n'
    const repaired = repairYamlDuplicateKeys(`${entry}\n${entry}\nz: 9`)

    expect(repaired).toBe(`${entry}\nz: 9`)
    expect(jsYaml.load(repaired)).toEqual({ a: { text: 'one\n\n' }, z: 9 })
  })

  it.each([
    't: |\n  one\n# c\n  two',
    'a:\n  t: |\n    one\n# c\n    two',
    't: foo [\n  a\n]',
    't: foo {\n  a: b\n}',
    't: text\n  continued\ninvalid boundary',
  ])('leaves both complete entries untouched when their boundaries are malformed: %s', (entry) => {
    const input = `${entry}\n${entry}\nz: 9`

    expect(repairYamlDuplicateKeys(input)).toBe(input)
    expect(() => jsYaml.load(input)).toThrow()
  })

  it.each(['t: foo [1]', 't: foo [\n  continued'])(
    'treats brackets inside plain scalar text as text: %s', (entry) => {
      expect(repairYamlDuplicateKeys(`${entry}\n${entry}`)).toBe(entry)
      expect(() => jsYaml.load(entry)).not.toThrow()
    },
  )

  it('handles a whitespace-only sequence tail without overlapping whitespace matches', () => {
    const input = `-${' '.repeat(50_000)}\r`

    expect(repairYamlDuplicateKeys(input)).toBe(input)
    expect(repairYamlNestedMappingChildren(input, { parent: ['answer'] })).toBe(input)
  })

  it.each([
    ['literal scalar', 't: |\n  one\nt: |\n  two'],
    ['folded scalar', 't: >-\n  one\nt: >-\n  two'],
    ['nested mapping', 'options:\n  value: one\noptions:\n  value: two'],
    ['nested list', 'options:\n  - one\noptions:\n  - two'],
    ['indentless list', 'options:\n- one\noptions:\n- two'],
    ['plain continuation', 't: first\n  one\nt: first\n  two'],
    ['block whitespace', 't: |\n  one\n\n  two\nt: |\n  one\n \n  two'],
    ['kept trailing blank', 't: |+\n  one\n\nt: |+\n  one'],
    ['multiline quoted value', 't: "first\none"\nt: "first\ntwo"'],
    ['multiline flow sequence', 't: [\none]\nt: [\ntwo]'],
    ['multiline flow mapping', 't: {\nvalue: one}\nt: {\nvalue: two}'],
  ])('leaves conflicting %s entries for YAML to reject', (_, input) => {
    expect(repairYamlDuplicateKeys(input)).toBe(input)
    expect(() => jsYaml.load(input)).toThrow()
  })

  it.each([
    ['nested mapping', 'options:\n  value: one'],
    ['plain continuation', 't: first\n  one'],
    ['indentless list', 'options:\n- one\n- two'],
    ['kept trailing blank', 't: |+\n  one\n'],
  ])('removes complete identical %s entries', (_, entry) => {
    const input = `${entry}\n${entry}\nz: 9`
    const expected = `${entry}\nz: 9`

    expect(repairYamlDuplicateKeys(input)).toBe(expected)
    expect(jsYaml.load(expected)).toEqual(jsYaml.load(`${entry}\nz: 9`))
    expect(repairYamlDuplicateKeys(expected)).toBe(expected)
  })

  it.each(['', '\n'])('removes an identical final entry with terminator %j', (ending) => {
    const input = `t: |\n  one\nt: |\n  one${ending}`

    expect(jsYaml.load(repairYamlDuplicateKeys(input))).toEqual({ t: 'one\n' })
  })

  it.each([
    'body: "first\nx: one\nx: one\nlast"',
    'body: \'first\nx: one\nx: one\nlast\'',
    'body: &anchor |\n  x: one\n  x: one',
    'body: !!str |\n  x: one\n  x: one',
    '- body: &anchor |\n    x: one\n    x: one',
    'body: [\n  "first\n  x: one\n  x: one\n  last"\n  ]',
    'body: ["first]\n  x: one\n  x: one\n  last"]',
    '- "first\n  x: one\n  x: one\n  last"',
    '- &anchor |\n  x: one\n  x: one',
    '- ["first\n  x: one\n  x: one\n  last"]',
  ])('leaves text alone when the scalar extent needs more than indentation: %s', (input) => {
    expect(repairYamlDuplicateKeys(input)).toBe(input)
  })

  it('preserves quoted flow-body bytes while repairing an unrelated duplicate key', () => {
    const body = [
      'body: [',
      '  "hello',
      '  x: same',
      '  x: same',
      '  x: same',
      '  world"',
      '  ]',
    ].join('\n')
    const input = `${body}\ntitle: same\ntitle: same`
    const repaired = repairYamlDuplicateKeys(input)
    const expectedBody = (jsYaml.load(body) as { body: string[] }).body

    expect(repaired).toBe(`${body}\ntitle: same`)
    expect(jsYaml.load(repaired)).toEqual({
      body: expectedBody,
      title: 'same',
    })
    expect(expectedBody[0]).toContain('x: same x: same x: same')
  })

  it.each(['t: |', 't: |2', '- |', '- t: |'])('preserves repeated literal keys inside retained %s', (header) => {
    const input = `${header}\n    name: a\n    name: a`

    expect(repairYamlDuplicateKeys(input)).toBe(input)
  })

  it.each(['- t: |', '-   t: |'])('resumes duplicate-key repair after sequence mapping scalar %s', (header) => {
    const indent = header.indexOf('t:')
    const siblingIndent = ' '.repeat(indent)
    const bodyIndent = ' '.repeat(indent + 2)
    const input = `${header}\n${bodyIndent}name: a\n${bodyIndent}name: a\n# external comment\n${siblingIndent}z: 9\n${siblingIndent}z: 9`
    const expected = `${header}\n${bodyIndent}name: a\n${bodyIndent}name: a\n# external comment\n${siblingIndent}z: 9`

    expect(repairYamlDuplicateKeys(input)).toBe(expected)
    expect(jsYaml.load(expected)).toEqual([{ t: 'name: a\nname: a\n', z: 9 }])
  })

  it('leaves duplicate-looking text inside a compact nested sequence scalar alone', () => {
    const input = [
      'items:',
      '  - - |- # sub-task',
      '      title: hello: world',
      '      command: 1',
      '      command: 1',
      '    status: done',
      'status: done',
      'status: done',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe([
      'items:',
      '  - - |- # sub-task',
      '      title: hello: world',
      '      command: 1',
      '      command: 1',
      '    status: done',
      'status: done',
    ].join('\n'))
  })

  it('resumes duplicate-key repair after a quoted sequence mapping scalar', () => {
    const input = [
      'items:',
      '  - "script": |',
      '      echo one',
      '    status: done',
      '    status: done',
    ].join('\n')

    expect(repairYamlDuplicateKeys(input)).toBe([
      'items:',
      '  - "script": |',
      '      echo one',
      '    status: done',
    ].join('\n'))
  })

  it.each(['# keep me\nz: 9', '# keep me'])('preserves external comments after a duplicate scalar before %s', (tail) => {
    const input = `t: |\n  one\nt: |\n  one\n${tail}`

    expect(repairYamlDuplicateKeys(input)).toBe(`t: |\n  one\n${tail}`)
  })

  it('preserves invalid continuation after an external comment for YAML to reject', () => {
    const input = 't: |\n  one\n\n  two\nt: |\n  one\n# note\n  two\nz: 9'
    const repaired = repairYamlDuplicateKeys(input)

    expect(repaired).toBe(input)
    expect(() => jsYaml.load(repaired)).toThrow()
  })

  it('preserves external comments without leaking removed nested mapping children', () => {
    const input = 'options:\n  - a\n  - b\noptions:\n  - a\n# keep me\n  - b\n# keep this too\nz: 9'
    const repaired = repairYamlDuplicateKeys(input)

    expect(repaired).toBe('options:\n  - a\n  - b\n# keep me\n# keep this too\nz: 9')
    expect(jsYaml.load(repaired)).toEqual({ options: ['a', 'b'], z: 9 })
  })

  it.each([
    [
      'an exact duplicate block scalar',
      ['t: |', '  one', '  two', 't: |', '  one', '  two', 'z: 9'].join('\n'),
      ['t: |', '  one', '  two', 'z: 9'].join('\n'),
    ],
    [
      'a duplicate whose body carries comment lines',
      ['t: |', '  one', '  # note', '  two', 't: |', '  one', '  # note', '  two', 'z: 9'].join('\n'),
      ['t: |', '  one', '  # note', '  two', 'z: 9'].join('\n'),
    ],
    [
      'a duplicate whose body looks like a mapping',
      ['t: |', '  key: value', '  other: thing', 't: |', '  key: value', '  other: thing', 'z: 9'].join('\n'),
      ['t: |', '  key: value', '  other: thing', 'z: 9'].join('\n'),
    ],
    [
      'a duplicate whose body looks like a sequence',
      ['t: |', '  - one', '  - two', 't: |', '  - one', '  - two', 'z: 9'].join('\n'),
      ['t: |', '  - one', '  - two', 'z: 9'].join('\n'),
    ],
    [
      'a duplicate key opening a nested block',
      ['options:', '  - a', '  - b', 'options:', '  - a', '  - b', 'z: 9'].join('\n'),
      ['options:', '  - a', '  - b', 'z: 9'].join('\n'),
    ],
  ])('removes %s', (_, input, expected) => {
    expect(repairYamlDuplicateKeys(input)).toBe(expected)
  })

  it('keeps same-key lines whose values differ, for js-yaml to reject', () => {
    const input = ['a: 1', 'a: 2'].join('\n')
    expect(repairYamlDuplicateKeys(input)).toBe(input)
  })

  it.each(['', ' '])('removes the whole duplicate scalar across a %j line', (gap) => {
    const input = ['t: |', '  one', gap, '  two', 't: |', '  one', gap, '  two', 'z: 9'].join('\n')
    const repaired = repairYamlDuplicateKeys(input)

    expect(repaired).toBe(['t: |', '  one', gap, '  two', 'z: 9'].join('\n'))
    expect(jsYaml.load(repaired)).toEqual({ t: 'one\n\ntwo\n', z: 9 })
    expect(repairYamlDuplicateKeys(repaired)).toBe(repaired)
  })
})

/**
 * A block scalar body is text, not YAML, and every repair that walks lines
 * tracks one so it can leave that text alone.
 *
 * Most repairs in this file carry that tracking, and `repairYamlDuplicateKeys`
 * has its own case below. Disabling the skip in each of them, one at a time,
 * turned only three of these tests red — so the rest were free to rewrite the
 * inside of a block scalar with nothing to catch it, which is how a repair
 * invents text rather than reformatting it. How many carry it is not the point
 * and keeps changing; "no repair rewrites a block scalar body" at the end of
 * this file is the check that does not go stale. Each case below is
 * built the same way: the exact line the repair *does* fix, placed once inside
 * a block scalar body and once after it. The body has to survive and the line
 * after it has to be repaired — a case that only checked the body would pass on
 * a repair that had stopped working altogether.
 */
describe.concurrent('block scalar bodies are left alone', () => {
  it.each([
    [
      'repairYamlDoubleQuotedScalarInnerQuotes',
      repairYamlDoubleQuotedScalarInnerQuotes,
      ['body: |', '  note: "he said "hi" today"', 'note: "he said "hi" today"'].join('\n'),
      ['body: |', '  note: "he said "hi" today"', 'note: "he said \\"hi\\" today"'].join('\n'),
    ],
    [
      'repairYamlFreeTextScalars',
      repairYamlFreeTextScalars,
      ['body: |', '  free_text: Log type: structured trace', 'free_text: Log type: structured trace'].join('\n'),
      ['body: |', '  free_text: Log type: structured trace', 'free_text: "Log type: structured trace"'].join('\n'),
    ],
    [
      'repairYamlQuotedScalarFragments',
      repairYamlQuotedScalarFragments,
      ['body: |', '  description: "pink" remains supported.', 'description: "pink" remains supported.'].join('\n'),
      ['body: |', '  description: "pink" remains supported.', 'description: "\\"pink\\" remains supported."'].join('\n'),
    ],
    [
      'repairYamlReservedIndicatorScalars',
      repairYamlReservedIndicatorScalars,
      ['body: |', '  owner: @loop-troop', 'owner: @loop-troop'].join('\n'),
      ['body: |', '  owner: @loop-troop', 'owner: "@loop-troop"'].join('\n'),
    ],
    [
      'repairYamlPlainScalarColons',
      repairYamlPlainScalarColons,
      ['body: |', '  key: hello world: foo bar', 'key: hello world: foo bar'].join('\n'),
      ['body: |', '  key: hello world: foo bar', 'key: "hello world: foo bar"'].join('\n'),
    ],
    [
      'repairYamlMappingKeyColonSpace',
      repairYamlMappingKeyColonSpace,
      ['body: |', '  artifact:interview', 'artifact:interview'].join('\n'),
      ['body: |', '  artifact:interview', 'artifact: interview'].join('\n'),
    ],
    [
      'repairYamlDoubleQuotedInvalidEscapes',
      repairYamlDoubleQuotedInvalidEscapes,
      ['body: |', '  pattern: "^\\+(?!\\+\\+)"', 'pattern: "^\\+(?!\\+\\+)"'].join('\n'),
      ['body: |', '  pattern: "^\\+(?!\\+\\+)"', 'pattern: "^\\\\+(?!\\\\+\\\\+)"'].join('\n'),
    ],
  ])('%s', (_, repair, input, expected) => {
    expect(repair(input)).toBe(expected)
  })

  it('repairYamlUnclosedQuotes does not close a quote inside a block scalar', () => {
    // No "after" line here: the repair closes a quote by looking at the line
    // that follows, so the body's own successor is what has to be ignored.
    const input = [
      'items:', '  - id: Q01', '    question: |',
      '      answer: "unterminated', '      phase: foundation', '  - id: Q02',
    ].join('\n')

    expect(repairYamlUnclosedQuotes(input)).toBe(input)
    expect(repairYamlUnclosedQuotes(['  - id: Q04', '    question: "unterminated', '    phase: foundation'].join('\n')))
      .toBe(['  - id: Q04', '    question: "unterminated"', '    phase: foundation'].join('\n'))
  })

  it('repairYamlSequenceEntryIndent does not straighten dashes inside a block scalar', () => {
    const input = [
      'questions:', '  - id: Q01', '    question: |',
      '      - id: Q02', '       - id: Q03', '  - id: Q04',
    ].join('\n')

    expect(repairYamlSequenceEntryIndent(input)).toBe(input)
    expect(repairYamlSequenceEntryIndent(['questions:', '  - id: Q01', '   - id: Q02'].join('\n')))
      .toBe(['questions:', '  - id: Q01', '  - id: Q02'].join('\n'))
  })

  it('repairYamlInlineKeys does not split a body line into two', () => {
    // The defect this found: it skipped the block scalar *header* and then
    // tokenized the body like any other line, so a value a model wrote came
    // back with a newline in the middle of it.
    const input = ['description: |', '  key1: value1 key2: value2', 'key1: value1 key2: value2'].join('\n')

    expect(repairYamlInlineKeys(input)).toBe(
      ['description: |', '  key1: value1 key2: value2', 'key1: value1', 'key2: value2'].join('\n'),
    )
  })

  it('repairYamlInlineKeys keeps skipping a body across a blank line', () => {
    const input = ['description: |', '  one', '', '  key1: v1 key2: v2', 'next: 1'].join('\n')

    expect(repairYamlInlineKeys(input)).toBe(input)
  })

  it('repairYamlSequenceItemPrimaryKeys does not name a bare scalar inside a block scalar', () => {
    const options = { beads: { primaryKey: 'id', childKeys: ['title', 'description'] } }
    const input = [
      'beads:',
      '  - id: b1',
      '    description: |',
      '      beads:',
      '        - config-xml-json-marshalling',
      '          title: Implement XML/JSON unmarshalling',
      '  - config-xml-json-marshalling',
      '    title: Implement XML/JSON unmarshalling',
    ].join('\n')

    const result = repairYamlSequenceItemPrimaryKeys(input, options)

    expect(result.yaml).toBe([
      'beads:',
      '  - id: b1',
      '    description: |',
      '      beads:',
      '        - config-xml-json-marshalling',
      '          title: Implement XML/JSON unmarshalling',
      '  - id: config-xml-json-marshalling',
      '    title: Implement XML/JSON unmarshalling',
    ].join('\n'))
    // The reported repair is the real one, on the line after the body: a repair
    // reported for a line inside the body would be reported to the user too.
    expect(result.repairs).toEqual([
      { parentKey: 'beads', primaryKey: 'id', value: 'config-xml-json-marshalling', line: 7 },
    ])
  })
})

/**
 * The header grammar, which decides whether any of that skipping happens.
 *
 * Sixteen copies of the pattern lived in four variants, and a repair whose copy
 * did not recognise a header simply never entered its block-scalar state. These
 * are the shapes that were missed everywhere: an explicit indentation
 * indicator, a trailing comment, and a block scalar as a sequence entry.
 */
describe.concurrent('block scalar headers YAML allows', () => {
  const bodyLine = '  key1: value1 key2: value2'

  /**
   * The four patterns are written out rather than composed, so nothing but this
   * holds them to the same grammar. A `new RegExp` over a shared string would
   * have been the compiler's job — and a non-literal constructor, which the
   * security scanner reads as a finding.
   */
  it('spells the same indicator and tail in all four patterns', () => {
    const indicator = '[>|](?:[+-][1-9]?|[1-9][+-]?)?'
    const tail = String.raw`(?:\s+#.*)?\s*$`

    for (const pattern of [
      MAPPING_BLOCK_SCALAR_HEADER,
      LIST_BLOCK_SCALAR_HEADER,
      BLOCK_SCALAR_HEADER,
      BLOCK_SCALAR_VALUE,
    ]) {
      expect(pattern.source).toContain(indicator)
      expect(pattern.source.endsWith(tail)).toBe(true)
    }
  })

  it.each([
    ['a mapping header', MAPPING_BLOCK_SCALAR_HEADER, 'description: |2', '- |2'],
    ['a sequence header', LIST_BLOCK_SCALAR_HEADER, '- |2', 'description: |2'],
  ])('%s matches its own form and not the other', (_, pattern, matches, doesNot) => {
    expect(pattern.test(matches)).toBe(true)
    expect(pattern.test(doesNot)).toBe(false)
  })

  it('matches either form through the combined pattern', () => {
    expect(BLOCK_SCALAR_HEADER.test('description: |2')).toBe(true)
    expect(BLOCK_SCALAR_HEADER.test('- |2')).toBe(true)
    expect(BLOCK_SCALAR_HEADER.test('description: not a block')).toBe(false)
  })

  it.each(['- - |', '- - |- # nested body'])('recognizes compact nested sequence headers through the shared guard: %s', (header) => {
    expect(LIST_BLOCK_SCALAR_HEADER.test(header)).toBe(true)
    expect(isBlockScalarHeaderLine(header)).toBe(true)
  })

  it.each([
    ['description: plain text', false],
    ['- item', false],
    ['', false],
    ['a | b', false],
    ['x > y', false],
    ['  |', true],
    ['- >-', true],
    ['key: |2', true],
  ])('classifies %j through the shared guard', (line, expected) => {
    expect(isBlockScalarHeaderLine(line)).toBe(expected)
  })

  it.each([
    ['a plain indicator', 'description: |'],
    ['a folded indicator', 'description: >'],
    ['a chomping indicator', 'description: |-'],
    ['a keep indicator', 'description: |+'],
    ['an explicit indentation indicator', 'description: |2'],
    ['both indicators', 'description: |2-'],
    ['both indicators the other way round', 'description: >-2'],
    ['a trailing comment', 'description: | # note'],
    ['a chomping indicator and a comment', 'description: >- # note'],
  ])('leaves the body under %s alone', (_, header) => {
    const input = [header, bodyLine, 'after: 1'].join('\n')

    expect(repairYamlInlineKeys(input)).toBe([header, bodyLine, 'after: 1'].join('\n'))
  })

  it('leaves the body of a sequence-entry block scalar alone', () => {
    const input = ['items:', '  - |', '    key1: value1 key2: value2'].join('\n')

    expect(repairYamlInlineKeys(input)).toBe(input)
  })

  it.each([
    ['|', 'a plain indicator'],
    ['|2', 'an indentation indicator'],
    ['>', 'a folded indicator'],
    ['| # note', 'a trailing comment'],
  ])('repairYamlPlainScalarColons leaves an indented list body under %s alone', (header) => {
    // Recognising the header was not enough here: `|` is a safe value start, so
    // the line was pushed and skipped before the loop's arming ran, and the
    // body was quoted line by line.
    const input = ['key:', `  - ${header}`, '    key1: v1 key2: v2'].join('\n')

    expect(repairYamlPlainScalarColons(input)).toBe(input)
  })

  it('repairYamlPlainScalarColons resumes after an indented list block scalar', () => {
    const input = ['key:', '  - |', '    text', 'after: a: b'].join('\n')

    expect(repairYamlPlainScalarColons(input)).toBe(
      ['key:', '  - |', '    text', 'after: "a: b"'].join('\n'),
    )
  })

  it.each([
    ['repairYamlPlainScalarColons', repairYamlPlainScalarColons, '   key: a: b', 'key: a: b', 'key: "a: b"'],
    ['repairYamlReservedIndicatorScalars', repairYamlReservedIndicatorScalars, '   owner: @x', 'owner: @x', 'owner: "@x"'],
  ])('%s skips a body under an indentation indicator and resumes after it', (_, repair, body, after, repaired) => {
    // The gap was never one repair's: the pattern family had no `[1-9]` in it,
    // so every one of them tokenized a body opened with `|2`.
    const input = ['description: |2', body, after].join('\n')

    expect(repair(input)).toBe(['description: |2', body, repaired].join('\n'))
  })
})

/**
 * Every repair, over every body line, in every header form.
 *
 * Four rounds of review found the same defect four times, each time in a
 * repair the previous round's enumeration had missed: I listed the functions
 * that already tracked a block scalar, or the header shape one reviewer
 * reported, instead of the set the rule governs — *every* repair, against
 * *every* way a body line can look. This table is that set, so the next repair
 * added to this file is covered by construction rather than by whoever
 * remembers to add a case.
 *
 * The rule: a literal block's body is text. No repair may change a byte of it.
 */
describe.concurrent('no repair rewrites a block scalar body', () => {
  /** Every exported repair, called the way its own signature requires. */
  const repairs: Array<[string, (yaml: string) => string]> = [
    ['repairYamlListDashSpace', repairYamlListDashSpace],
    ['repairYamlIndentation', repairYamlIndentation],
    ['repairYamlSequenceItemPrimaryKeys', (yaml) => repairYamlSequenceItemPrimaryKeys(yaml, {
      items: { primaryKey: 'id', childKeys: ['title'] },
    }).yaml],
    ['repairYamlInlineSequenceParents', repairYamlInlineSequenceParents],
    ['repairYamlMappingKeyColonSpace', repairYamlMappingKeyColonSpace],
    ['repairYamlDoubleQuotedInvalidEscapes', repairYamlDoubleQuotedInvalidEscapes],
    ['repairYamlDoubleQuotedScalarInnerQuotes', repairYamlDoubleQuotedScalarInnerQuotes],
    ['repairYamlNestedMappingChildren', (yaml) => repairYamlNestedMappingChildren(yaml, { parent: ['answer'] })],
    ['repairYamlSequenceEntryIndent', repairYamlSequenceEntryIndent],
    ['repairYamlDuplicateKeys', repairYamlDuplicateKeys],
    ['repairYamlFreeTextScalars', repairYamlFreeTextScalars],
    ['repairYamlQuotedScalarFragments', repairYamlQuotedScalarFragments],
    ['repairYamlTypeUnionScalars', repairYamlTypeUnionScalars],
    ['repairYamlReservedIndicatorScalars', repairYamlReservedIndicatorScalars],
    ['repairYamlInlineKeys', repairYamlInlineKeys],
    ['repairYamlWrappedPlainListScalars', repairYamlWrappedPlainListScalars],
    ['repairYamlPlainScalarColons', repairYamlPlainScalarColons],
    ['repairYamlUnclosedQuotes', repairYamlUnclosedQuotes],
  ]

  /** Every body line that has been reported rewritten, and its neighbours. */
  const bodyLines = [
    'key1: value1 key2: value2',
    '-key: value',
    'items: - item',
    'prose reports value: false',
    '- not an entry',
    'owner: @handle',
    'key: a: b',
    'answer: text',
    'question: "unterminated',
    'type: "epic" | "user_story"',
    'free_text: Log type: trace',
    '`backticks` and a trailing colon:',
  ]

  /** Every header form YAML allows, mapping and sequence. */
  const headers = ['|', '|-', '|+', '|2', '>', '>-', '>2', '| # note', '>- # note']

  it('covers every repair this module exports', async () => {
    // The table above is a list, and a list is exactly what kept going stale:
    // four rounds of review, four repairs missed. A repair added to the module
    // and not to the table would otherwise be untested for this rule.
    const module = await import('../yamlRepair')
    const exported = Object.entries(module)
      .filter(([name, value]) => name.startsWith('repairYaml') && typeof value === 'function')
      .map(([name]) => name)

    expect(repairs.map(([name]) => name).sort()).toEqual(exported.sort())
  })

  it.each(repairs)('%s leaves every body line alone under a mapping header', (_, repair) => {
    for (const header of headers) {
      for (const body of bodyLines) {
        const input = ['parent:', `  body: ${header}`, `    ${body}`, '  answer: text'].join('\n')
        expect(repair(input), `${header} / ${body}`).toBe(input)
      }
    }
  })

  it.each(repairs)('%s leaves every body line alone under a sequence header', (_, repair) => {
    for (const header of headers) {
      for (const body of bodyLines) {
        const input = ['items:', `  - ${header}`, `    ${body}`].join('\n')
        expect(repair(input), `- ${header} / ${body}`).toBe(input)
      }
    }
  })

  it.each([
    [
      'repairYamlIndentation',
      repairYamlIndentation,
      ['items:', '  - id: one', '   title: title'].join('\n'),
      ['parent:', '  body: |', '    items:', '      - id: one', '     title: title', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlSequenceItemPrimaryKeys',
      (yaml: string) => repairYamlSequenceItemPrimaryKeys(yaml, { items: { primaryKey: 'id', childKeys: ['title'] } }).yaml,
      ['items:', '  - item-one', '    title: title'].join('\n'),
      ['parent:', '  body: |', '    items:', '      - item-one', '        title: title', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlMappingKeyColonSpace',
      repairYamlMappingKeyColonSpace,
      ['items:', '  - id:one', '    title: title'].join('\n'),
      ['parent:', '  body: |', '    items:', '      - id:one', '        title: title', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlDoubleQuotedInvalidEscapes',
      repairYamlDoubleQuotedInvalidEscapes,
      'command: "\\+"',
      ['parent:', '  body: |', '    command: "\\+"', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlNestedMappingChildren',
      (yaml: string) => repairYamlNestedMappingChildren(yaml, { summary: ['goals'] }),
      ['summary:', 'goals:', '  - one'].join('\n'),
      ['parent:', '  body: |', '    summary:', '    goals:', '      - one', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlDuplicateKeys',
      repairYamlDuplicateKeys,
      ['title: same', 'title: same', 'anchor: &a value'].join('\n'),
      ['parent:', '  body: |', '    title: same', '    title: same', '  answer: text'].join('\n'),
    ],
    [
      'repairYamlWrappedPlainListScalars',
      repairYamlWrappedPlainListScalars,
      ['items:', '  - prose reports value: false, and', '    continued line here'].join('\n'),
      ['parent:', '  body: |', '    items:', '      - prose reports value: false, and', '        continued line here', '  answer: text'].join('\n'),
    ],
  ] as Array<[string, (yaml: string) => string, string, string]>)('%s changes its malformed form outside a block and leaves the same body intact', (_name, repair, outside, block) => {
    expect(repair(outside)).not.toBe(outside)
    expect(repair(block)).toBe(block)
  })
})
