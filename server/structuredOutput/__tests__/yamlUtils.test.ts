import * as fc from 'fast-check'
import * as jsYaml from 'js-yaml'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  appendWrapperKeyRepairWarning,
  buildStructuredRetryPrompt,
  collectStructuredCandidates,
  findMaybeUnwrappedWrapperPath,
  getValueByAliases,
  maybeUnwrapRecord,
  parseYamlOrJsonCandidate,
  repairCoverageGapStringList,
  REPAIR_PIPELINE_VERSION,
  toBoolean,
  toInteger,
  toOptionalString,
  toOrdinalInteger,
  toStringArray,
  unwrapExplicitWrapperRecord,
} from '../yamlUtils'

describe.concurrent('buildStructuredRetryPrompt', () => {
  it('keeps retry prompts focused on schema correction only', () => {
    const prompt = buildStructuredRetryPrompt([], {
      validationError: 'missing schema_version',
      rawResponse: 'draft: nope',
    })

    expect(prompt[0]?.content).toContain('## Structured Output Retry')
    expect(prompt[0]?.content).toContain('missing schema_version')
    expect(prompt[0]?.content).not.toContain('Do not use tools.')
  })
})

describe.concurrent('collectStructuredCandidates', () => {
  it.each(['\n', '\r\n'])('reads a fenced document past a code block nested in one of its values (%j)', (eol) => {
    const document = [
      'beads:',
      '  - id: one',
      '    description: |',
      '      Run:',
      '      ```bash',
      '      npm install',
      '      ```',
      '  - id: two',
    ].join(eol)
    const candidates = collectStructuredCandidates(['Here it is:', '```yaml', document, '```', 'Done.'].join(eol))

    // The first fenced candidate wins, so the truncated one must not come before the whole document.
    expect(candidates[1]).toBe(document)
  })

  it.each(['```yaml\n%\n```', '<result>\n%\n</result>'])('offers a wrapped value as written before its transcript-stripped form (%j)', (wrapper) => {
    const document = 'note: |\n  Output:\n  [error] refused'
    const candidates = collectStructuredCandidates(`Done.\n${wrapper.replaceAll('%', document)}`, { tags: ['result'] })
    const stripped = candidates.indexOf('note: |\n  Output:\nrefused')

    expect(stripped).toBeGreaterThan(0)
    expect(candidates.slice(0, stripped)).toContain(document)
  })

  it('deduplicates raw, transcript-stripped, fenced, tagged, and top-level candidates', () => {
    const candidates = collectStructuredCandidates([
      '[assistant] Please parse this response:',
      '```json',
      '{"answer": 1}',
      '```',
      '<result>',
      '{"answer": 2}',
      '</result>',
      'answer: 3',
    ].join('\n'), { tags: ['result'], topLevelHints: ['answer'] })

    expect(candidates).toContain('[assistant] Please parse this response:\n```json\n{"answer": 1}\n```\n<result>\n{"answer": 2}\n</result>\nanswer: 3')
    expect(candidates).toContain('Please parse this response:\n```json\n{"answer": 1}\n```\n<result>\n{"answer": 2}\n</result>\nanswer: 3')
    expect(candidates).toContain('{"answer": 1}')
    expect(candidates).toContain('{"answer": 2}')
    expect(candidates).toContain('answer: 3')
    expect(new Set(candidates).size).toBe(candidates.length)
  })

  it('recovers top-level hints glued after a recoverable prose prefix', () => {
    expect(collectStructuredCandidates('prose before payload: answer: 4\nnext: true', {
      topLevelHints: ['answer'],
    })).toContain('answer: 4\nnext: true')
  })

  it('orders fenced, tagged, top-level, and glued candidates the same on every call', () => {
    const content = [
      'Intro without a colon',
      'Here is the payload answer: 1 and status: ok',
      '```yaml',
      'answer: 2',
      '```',
      '<result>answer: 3</result>',
      'status: done',
    ].join('\n')
    const options = { tags: ['result'], topLevelHints: ['answer', ' status ', ''] }
    const expected = [
      content,
      'answer: 2',
      'answer: 3',
      'answer: 2\n```\n<result>answer: 3</result>\nstatus: done',
      'answer: 1 and status: ok\n```yaml\nanswer: 2\n```\n<result>answer: 3</result>\nstatus: done',
      'status: ok\n```yaml\nanswer: 2\n```\n<result>answer: 3</result>\nstatus: done',
    ]

    expect(collectStructuredCandidates(content, options)).toEqual(expected)
    expect(collectStructuredCandidates(content, options)).toEqual(expected)
  })

  it('adds candidates found only after transcript prefixes are stripped', () => {
    const content = [
      '[assistant] Summary first: answer: 1',
      '[assistant][tool] answer: 2',
      'no colon here',
      'note -- answer: 3',
    ].join('\n')

    expect(collectStructuredCandidates(content, { topLevelHints: ['answer'] })).toEqual([
      content,
      'Summary first: answer: 1\nanswer: 2\nno colon here\nnote -- answer: 3',
      'answer: 1\n[assistant][tool] answer: 2\nno colon here\nnote -- answer: 3',
      'answer: 2\nno colon here\nnote -- answer: 3',
      'answer: 3',
      'answer: 1\nanswer: 2\nno colon here\nnote -- answer: 3',
    ])
  })
})

describe.concurrent('structured output normalization helpers', () => {
  it('unwraps preferred and singleton records while preserving multi-key records', () => {
    const nested = { data: { payload: { answer: 42, other: true }, metadata: 'kept' } }
    expect(maybeUnwrapRecord(nested, ['payload'])).toEqual({ answer: 42, other: true })
    expect(maybeUnwrapRecord({ only: { answer: 42 } }, [])).toBe(42)
    const multiKey = { first: 1, second: 2 }
    expect(maybeUnwrapRecord(multiKey, [])).toBe(multiKey)
    expect(maybeUnwrapRecord('not a record', ['data'])).toBe('not a record')
    expect(maybeUnwrapRecord({ data: { answer: 42 } }, ['data'], 5)).toEqual({ data: { answer: 42 } })
  })

  it('unwraps explicit wrapper names without unwrapping arbitrary singleton records', () => {
    const wrapped = { DATA: { payload: { answer: 42 } } }
    expect(unwrapExplicitWrapperRecord(wrapped, ['data', 'payload'])).toEqual({ answer: 42 })
    const arbitrary = { only: { answer: 42 } }
    expect(unwrapExplicitWrapperRecord(arbitrary, ['data'])).toBe(arbitrary)
    expect(unwrapExplicitWrapperRecord({ data: { answer: 42 } }, ['data'], 5)).toEqual({ data: { answer: 42 } })
  })

  it('reports the path through nested singleton wrappers', () => {
    expect(findMaybeUnwrappedWrapperPath({ outer: { inner: { answer: 42 } } }, ['payload', 'result']))
      .toEqual(['outer', 'inner', 'answer'])

    const warnings: string[] = []
    appendWrapperKeyRepairWarning(warnings, ['outer', 'inner', 'payload'])
    expect(warnings).toEqual(['Removed wrapper key chain "outer -> inner -> payload" from top level.'])
  })

  it.each([
    ['1.foo\n2.src/bar.ts', ['foo', 'src/bar.ts']],
    ['1)foo\n\n2) bar', ['foo', 'bar']],
    ['1. - foo\n2. bar', ['foo', 'bar']],
    ['1.x branch\n2.x branch', ['1.x branch', '2.x branch']],
    ['2.x branch\n3.js', ['2.x branch', '3.js']],
    ['1.foo\nbar', ['1.foo', 'bar']],
    ['1.foo\n3.bar', ['1.foo', '3.bar']],
    ['1.5 s\n2.5 s', ['1.5 s', '2.5 s']],
    ['2FA\n--flag x', ['2FA', '--flag x']],
  ])('strips a number stuck to its text only in a list counting from 1 (%j)', (value, expected) => {
    expect(toStringArray(value)).toEqual(expected)
  })

  it('gives back a list sentence that YAML read as a mapping', () => {
    const sentence = `Conflict: ${'keep the stored value and tell the operator about it, '.repeat(4)}then stop`
    const entries = [sentence, 'Default: yes', 'Alias: @/lib and *', 'Empty:', 'Quote: it\'s "fine"']
    expect(toStringArray(entries.map((entry) => {
      const [key, ...rest] = entry.split(':')
      return { [key!]: rest.join(':').trim() || null }
    }))).toEqual(entries)
    expect(toStringArray([{ nested: { reason: sentence } }])).toEqual([`nested:\n  reason: '${sentence}'`])
  })

  it('normalizes list entries, dates, multiline values, and unsupported input', () => {
    const date = new Date('2025-03-04T05:06:07.000Z')
    expect(toStringArray([date, '  text  ', null, undefined, 4, { owner: 'model' }])).toEqual([
      '2025-03-04T05:06:07.000Z',
      'text',
      '4',
      'owner: model',
    ])
    expect(toStringArray('  - first\n* second\n3) third  ')).toEqual(['first', 'second', 'third'])
    // A digit, dot or dash that is part of the text is not a list marker.
    expect(toStringArray('- 2FA is on\n1. 3 retries\n1.5 s limit\n-v flag')).toEqual(['2FA is on', '3 retries', '1.5 s limit', '-v flag'])
    expect(toStringArray('  \n  ')).toEqual([])
    expect(toStringArray({ answer: 42 })).toEqual([])
    expect(toOptionalString(date)).toBe('2025-03-04T05:06:07.000Z')
    expect(toOptionalString('  text  ')).toBe('text')
    expect(toOptionalString('   ')).toBeUndefined()
    expect(toOptionalString(42)).toBeUndefined()
  })

  it('converts finite integers, ordinal labels, and common boolean spellings', () => {
    expect(toInteger(2.9)).toBe(2)
    expect(toInteger(' -3.8 ')).toBe(-3)
    expect(toInteger('not a number')).toBeNull()
    expect(toInteger(Number.POSITIVE_INFINITY)).toBeNull()
    expect(toInteger('  ')).toBeNull()
    expect(toOrdinalInteger('Alternative draft #12')).toBe(12)
    expect(toOrdinalInteger('draft 3')).toBe(3)
    expect(toOrdinalInteger('version 8')).toBe(8)
    expect(toOrdinalInteger('no ordinal')).toBeNull()
    expect(toBoolean(true)).toBe(true)
    expect(toBoolean(0)).toBe(false)
    expect(toBoolean(' YES ')).toBe(true)
    expect(toBoolean('N')).toBe(false)
    expect(toBoolean(2)).toBeNull()
    expect(toBoolean('unknown')).toBeNull()
    expect(toBoolean(null)).toBeNull()
  })
})

describe.concurrent('repairCoverageGapStringList', () => {
  it('repairs malformed direct list items and preserves safe nested values and following fields', () => {
    const repaired = repairCoverageGapStringList([
      'gaps:',
      '  - Root cause: missing validation',
      '  "Quoted reason" # keep comment',
      '  - already quoted',
      '  - |',
      '    preserved block body',
      '  # preserve comment',
      'issues:',
      '  - Another gap: missing output',
      'next: outside the gap list',
    ].join('\n'))

    expect(repaired.repairApplied).toBe(true)
    expect(repaired.repairWarnings).toEqual(['Repaired malformed coverage gap list items before reparsing.'])
    expect(repaired.content).toContain('  - "Root cause: missing validation"')
    expect(repaired.content).toContain('  - "Quoted reason" # keep comment')
    expect(repaired.content).toContain('  - "already quoted"')
    expect(repaired.content).toContain('  - |\n    preserved block body')
    expect(repaired.content).toContain('  # preserve comment')
    expect(repaired.content).toContain('  - "Another gap: missing output"\nnext: outside the gap list')
    expect(parseYamlOrJsonCandidate(repaired.content)).toEqual({
      gaps: ['Root cause: missing validation', 'Quoted reason', 'already quoted', 'preserved block body\n'],
      issues: ['Another gap: missing output'],
      next: 'outside the gap list',
    })
  })

  it('leaves valid lists and unrelated nested keys unchanged', () => {
    const content = 'gaps:\n  - "already quoted"\n  - |\n    preserved block body'
    expect(repairCoverageGapStringList(content)).toEqual({ content, repairApplied: false, repairWarnings: [] })
  })
})

describe.concurrent('parseYamlOrJsonCandidate', () => {
  it.each([
    [
      'invalid quoted escape with a misindented list property',
      ['items:', '  - id: first', '   pattern: "a\\+b"'].join('\n'),
      { items: [{ id: 'first', pattern: 'a\\+b' }] },
    ],
    [
      'inner quotes with a misindented list property',
      ['items:', '  - id: first', '   text: "Use `origin: "date"` safely."'].join('\n'),
      { items: [{ id: 'first', text: 'Use `origin: "date"` safely.' }] },
    ],
    [
      'colon-containing scalar with a misindented list property',
      ['items:', '  - id: first', '   summary: evidence: stale state'].join('\n'),
      { items: [{ id: 'first', summary: 'evidence: stale state' }] },
    ],
    [
      'reserved-indicator scalar with a misindented list property',
      ['items:', '  - id: first', '   owner: @team'].join('\n'),
      { items: [{ id: 'first', owner: '@team' }] },
    ],
    [
      'sequence entry with drifted sibling indentation',
      ['items:', '  - id: first', '    title: First', '   - id: second', '    title: Second'].join('\n'),
      { items: [{ id: 'first', title: 'First' }, { id: 'second', title: 'Second' }] },
    ],
    [
      'sequence entry and child property with drifted indentation',
      ['items:', '  - id: first', '    title: First', '   - id: second', '   title: Second'].join('\n'),
      { items: [{ id: 'first', title: 'First' }, { id: 'second', title: 'Second' }] },
    ],
  ] as const)('recovers %s without changing the visible field values', (_caseName, content, expected) => {
    expect(parseYamlOrJsonCandidate(content)).toEqual(expected)
  })

  it('rejects an unrepairable fenced candidate with the error its unfenced body gets', () => {
    const body = 'key: [unclosed\nother: value'
    const error = 'deficient indentation (2:1)\n\n 1 | key: [unclosed\n 2 | other: value\n-----^'
    const repairWarnings: string[] = []

    expect(() => parseYamlOrJsonCandidate(body)).toThrow(error)
    expect(() => parseYamlOrJsonCandidate(`\`\`\`yaml\n${body}\n\`\`\``, { repairWarnings })).toThrow(error)
    expect(repairWarnings).toEqual([])
  })

  it.each([
    ['mapping value beginning with comma', 'value: ,text', { value: ',text' }],
    ['mapping value beginning with closing bracket', 'value: ]text', { value: ']text' }],
    ['mapping value beginning with closing brace', 'value: }text', { value: '}text' }],
    ['list item beginning with comma', 'items:\n  - ,text', { items: [',text'] }],
    ['list item beginning with closing bracket', 'items:\n  - ]text', { items: [']text'] }],
    ['list item beginning with closing brace', 'items:\n  - }text', { items: ['}text'] }],
  ] as const)('parses %s without changing the scalar text', (_caseName, content, expected) => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate(content, { repairWarnings })).toEqual(expected)
    expect(repairWarnings).toContain('Quoted plain YAML scalars that began with reserved indicator characters (backtick, at sign, comma, closing bracket, or closing brace) before reparsing.')
  })

  it('reports all stripped XML-style lines when there are several', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      '<analysis>',
      '<result>',
      '<payload>',
      'answer: 42',
    ].join('\n'), { repairWarnings })

    expect(parsed).toEqual({ answer: 42 })
    expect(repairWarnings).toContain('Stripped XML-style tags <analysis>, <result>, and <payload> from the payload before parsing.')
  })

  it('preserves a flow-body string while repairing an unrelated duplicate key', () => {
    const body = [
      'body: [',
      '  "hello',
      '  x: same',
      '  x: same',
      '  x: same',
      '  world"',
      '  ]',
    ].join('\n')
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate(`${body}\ntitle: same\ntitle: same`, { repairWarnings }) as {
      body: string[]
      title: string
    }
    const expectedBody = (parseYamlOrJsonCandidate(body) as { body: string[] }).body

    expect(parsed.body).toEqual(expectedBody)
    expect(parsed.body[0]).toContain('x: same x: same x: same')
    expect(parsed.title).toBe('same')
    expect(repairWarnings).toContain('Removed duplicate YAML mapping keys before parsing.')
  })

  it('keeps key-shaped lines of a multi-line quoted value when another line needs repair', () => {
    expect(parseYamlOrJsonCandidate([
      'items:', '  - id: a', '    note: "Say', '      title: first', '      - then this"', '   title: wrong indent', '  - id: b',
    ].join('\n'))).toEqual({
      items: [{ id: 'a', note: 'Say title: first - then this', title: 'wrong indent' }, { id: 'b' }],
    })
  })

  it('still ends an unclosed quote at the next sibling key', () => {
    expect(parseYamlOrJsonCandidate('items:\n  - id: a\n    note: "Say\n    title: "x"\n'))
      .toEqual({ items: [{ id: 'a', note: 'Say', title: 'x' }] })
  })

  it('keeps the cache marker tied to both complete parser sources', () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const normalizeVersionDeclaration = (source: string) => source.replace(
      /export const REPAIR_PIPELINE_VERSION = '[^']+'/,
      "export const REPAIR_PIPELINE_VERSION = '<source-version>'",
    )
    const source = [
      readFileSync(resolve(repositoryRoot, 'shared/yamlRepair.ts'), 'utf8'),
      readFileSync(resolve(repositoryRoot, 'server/structuredOutput/yamlUtils.ts'), 'utf8'),
    ].map(normalizeVersionDeclaration)
    const expectedVersion = createHash('sha256').update(JSON.stringify(source)).digest('hex')

    expect(REPAIR_PIPELINE_VERSION).toBe(expectedVersion)
  })

  it.each([
    ['[EPIC-1, US-1]', ['EPIC-1', 'US-1']],
    ["['alpha', 'beta']", ['alpha', 'beta']],
    ['{owner: model}', { owner: 'model' }],
    ['[one, two,]', ['one', 'two']],
    ["[don't]", ["don't"]],
    ["{name: Bob's}", { name: "Bob's" }],
  ])('repairs duplicates and nested mappings beside closed YAML flow %s', (flow, refs) => {
    const repairWarnings: string[] = []
    const input = `refs: ${flow}\nparent:\nfirst: 1\nname: same\nname: same\n\nnext: 9`

    expect(parseYamlOrJsonCandidate(input, {
      nestedMappingChildren: { parent: ['first'] }, repairWarnings,
    })).toEqual({ refs, parent: { first: 1 }, name: 'same', next: 9 })
    expect(repairWarnings).toContain('Removed duplicate YAML mapping keys before parsing.')
  })

  it.each(['t: |\n  one\n# c\n  two', 't: foo [\n  a\n]', 't: foo {\n  a: b\n}'])(
    'rejects both malformed duplicate entries without reporting partial removal: %s', (entry) => {
      const repairWarnings: string[] = []

      expect(() => parseYamlOrJsonCandidate(`${entry}\n${entry}\nz: 9`, { repairWarnings })).toThrow()
      expect(repairWarnings).not.toContain('Removed duplicate YAML mapping keys before parsing.')
    },
  )

  it.each([
    ['block scalar', 't: |\n  one\nt: |\n  two'],
    ['nested mapping', 'options:\n  value: one\noptions:\n  value: two'],
    ['nested list', 'options:\n  - one\noptions:\n  - two'],
    ['indentless list', 'options:\n- one\noptions:\n- two'],
    ['plain multiline value', 't: first\n  one\nt: first\n  two'],
  ])('rejects conflicting duplicate %s values through the full repair cascade', (_, input) => {
    const repairWarnings: string[] = []

    expect(() => parseYamlOrJsonCandidate(input, { repairWarnings })).toThrow()
    expect(repairWarnings).not.toContain('Removed duplicate YAML mapping keys before parsing.')
  })

  it('removes complete duplicates even when another mapping has an anchor', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'title: first',
      'title: first',
      'anchored: &value retained',
      'other: second',
      'other: second',
    ].join('\n'), { repairWarnings }) as Record<string, unknown>

    expect(parsed).toEqual({ title: 'first', anchored: 'retained', other: 'second' })
    expect(repairWarnings).toContain('Removed duplicate YAML mapping keys before parsing.')
  })

  const interviewNestedMappingChildren = {
    generated_by: ['winner_model', 'generated_at', 'canonicalization'],
    answer: ['skipped', 'selected_option_ids', 'free_text', 'answered_by', 'answered_at'],
    summary: ['goals', 'constraints', 'non_goals', 'final_free_form_answer'],
    approval: ['approved_by', 'approved_at'],
  } as const

  it('repairs inline sequence parents before YAML can accept them as plain scalars', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate(
      'questions: - id: Q01 phase: foundation question: What behavior should the API expose?',
      { repairWarnings },
    ) as {
      questions: Array<{ id: string; phase: string; question: string }>
    }

    expect(repairWarnings).toContain('Repaired inline YAML sequence or mapping syntax before parsing.')
    expect(parsed.questions).toEqual([
      {
        id: 'Q01',
        phase: 'foundation',
        question: 'What behavior should the API expose?',
      },
    ])
  })

  it('preserves a valid nested sequence when raw YAML parses successfully', () => {
    expect(parseYamlOrJsonCandidate("items:\n  - - 'a: b'\n")).toEqual({ items: [['a: b']] })
  })

  it('keeps a nested sequence intact when a sibling still needs repair', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate([
      "items:",
      "  - - 'a: b'",
      '  -id: second',
      '    title: Second item',
    ].join('\n'), { repairWarnings })).toEqual({
      items: [['a: b'], { id: 'second', title: 'Second item' }],
    })
    expect(repairWarnings).toContain('Inserted the missing space after a YAML list dash before parsing.')
  })

  it('keeps explicit nested mapping recovery ahead of the raw YAML parse', () => {
    expect(parseYamlOrJsonCandidate([
      'summary:',
      'goals:',
      '  - one',
    ].join('\n'), {
      nestedMappingChildren: { summary: ['goals'] },
    })).toEqual({ summary: { goals: ['one'] } })
  })

  it('normalizes CRLF before applying line-based repairs and cache keys', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate('title: Fix parser: handle colons\r\nnext: ok\r\n', { repairWarnings })).toEqual({
      title: 'Fix parser: handle colons',
      next: 'ok',
    })
    expect(repairWarnings).toContain('Quoted YAML plain scalar values containing colon-space before reparsing.')
  })

  it('preserves XML-looking lines inside a block scalar and warns only for removed tags', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'owner: @loop-troop',
      '<metadata>',
      'snippet: |',
      '  <div>',
      '  hello',
      '  </div>',
    ].join('\n'), { repairWarnings }) as { owner: string; snippet: string }

    expect(parsed.snippet).toBe('<div>\nhello\n</div>\n')
    expect(repairWarnings).toContain('Stripped XML-style tags <metadata> from the payload before parsing.')
    expect(repairWarnings.join('\n')).not.toContain('<div>')
    expect(repairWarnings.join('\n')).not.toContain('</div>')
  })

  it('preserves literal content in a compact nested sequence block scalar', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate([
      'owner: @team',
      'items:',
      '  - - |- # sub-task',
      '      title: hello: world',
      '      command: 1',
      '      command: 1',
      'after: 1',
      'after: 1',
    ].join('\n'), { repairWarnings })).toEqual({
      owner: '@team',
      items: [['title: hello: world\ncommand: 1\ncommand: 1']],
      after: 1,
    })
    expect(repairWarnings).toContain('Removed duplicate YAML mapping keys before parsing.')
    expect(repairWarnings).toContain('Quoted plain YAML scalars that began with reserved indicator characters (backtick, at sign, comma, closing bracket, or closing brace) before reparsing.')
  })

  it('preserves literal content in a standalone block scalar', () => {
    expect(parseYamlOrJsonCandidate([
      'owner: @team',
      'body:',
      '  |',
      '    x: same',
      '    x: same',
    ].join('\n'))).toEqual({
      owner: '@team',
      body: 'x: same\nx: same\n',
    })
  })

  it('converts only non-string free text while preserving a valid folded answer', () => {
    const parsed = parseYamlOrJsonCandidate([
      'owner: @team',
      'free_text: false',
      'other:',
      '  free_text: first',
      '    second',
    ].join('\n')) as { free_text: string; other: { free_text: string } }

    expect(parsed).toMatchObject({ owner: '@team' })
    expect(parsed.free_text).toBe('false')
    expect(parsed.other.free_text).toBe('first second')
  })

  it('repairs same-indent nested mappings and free text after reserved-indicator quoting', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate([
      'generated_by:',
      'winner_model: model',
      'generated_at: today',
      'canonicalization: normalized',
      'owner: @team',
      'free_text: false',
    ].join('\n'), {
      nestedMappingChildren: interviewNestedMappingChildren,
      repairWarnings,
    })).toEqual({
      generated_by: {
        winner_model: 'model',
        generated_at: 'today',
        canonicalization: 'normalized',
      },
      owner: '@team',
      free_text: 'false',
    })
    expect(repairWarnings).toContain('Quoted plain YAML scalars that began with reserved indicator characters (backtick, at sign, comma, closing bracket, or closing brace) before reparsing.')
    expect(repairWarnings).toContain('Repaired inconsistent YAML indentation for nested mapping children.')
    expect(repairWarnings).toContain('Repaired YAML free_text scalar formatting before parsing.')
  })

  it('keeps a valid folded free_text value when an unrelated sibling needs repair', () => {
    expect(parseYamlOrJsonCandidate([
      'owner: @team',
      'answer:',
      '  free_text: first',
      '    second',
    ].join('\n'))).toEqual({
      owner: '@team',
      answer: { free_text: 'first second' },
    })
  })

  it.each([false, true])('preserves distinct canonical and alias answers (alias first: %s)', (aliasFirst) => {
    const entries = ['free_text: canonical answer', 'freeText: alias answer']
    if (aliasFirst) entries.reverse()
    const parsed = parseYamlOrJsonCandidate([...entries, 'other:', '  free_text: false'].join('\n'))
    expect(parsed).toEqual({ free_text: 'canonical answer', freeText: 'alias answer', other: { free_text: 'false' } })
  })

  it('does not strip text that only resembles an XML tag', () => {
    const repairWarnings: string[] = []
    expect(() => parseYamlOrJsonCandidate([
      '< metadata>',
      'title: keep this text',
    ].join('\n'), { repairWarnings })).toThrow()
    expect(repairWarnings.join('\n')).not.toContain('Stripped XML-style tags')
  })

  it('uses the mapping key column as the block base for list-item scalar siblings', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate([
      'items:',
      '  - body: |',
      '      text',
      '    owner: @loop-troop',
    ].join('\n'), { repairWarnings })).toEqual({
      items: [{ body: 'text\n', owner: '@loop-troop' }],
    })
    expect(repairWarnings).toContain('Quoted plain YAML scalars that began with reserved indicator characters (backtick, at sign, comma, closing bracket, or closing brace) before reparsing.')
  })

  it('repairs compact inline interview mappings before YAML can accept the wrong scalar shape', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'generated_by: winner_model: "openai/gpt-5.3-codex" generated_at: "2026-04-30T15:29:00Z" canonicalization: server_normalized',
      'questions: - id: "Q01" phase: "Foundation" prompt: "What problem are we solving?" source: compiled follow_up_round: null answer_type: single_choice options: - id: opt1 label: "Keep behavior" - id: opt2 label: "Change behavior" answer: skipped: false selected_option_ids: - opt1 free_text: \'\' answered_by: ai_skip answered_at: "2026-04-30T15:29:00Z"',
      'summary: goals: [] constraints: [] non_goals: [] final_free_form_answer: ""',
      'approval: approved_by: "" approved_at: ""',
    ].join('\n'), {
      nestedMappingChildren: interviewNestedMappingChildren,
      repairWarnings,
    }) as {
      generated_by: { winner_model: string; generated_at: string; canonicalization: string }
      questions: Array<{
        options: Array<{ id: string; label: string }>
        answer: { selected_option_ids: string[]; answered_at: string }
      }>
    }

    expect(repairWarnings).toContain('Repaired inline YAML sequence or mapping syntax before parsing.')
    expect(parsed.generated_by).toEqual({
      winner_model: 'openai/gpt-5.3-codex',
      generated_at: '2026-04-30T15:29:00Z',
      canonicalization: 'server_normalized',
    })
    expect(parsed.questions[0]?.options).toEqual([
      { id: 'opt1', label: 'Keep behavior' },
      { id: 'opt2', label: 'Change behavior' },
    ])
    expect(parsed.questions[0]?.answer.selected_option_ids).toEqual(['opt1'])
  })

  it('quotes header-like list scalars before YAML can accept them as mappings', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'api_contracts:',
      '  - Content-Disposition: attachment; filename=synonyms.json',
      'gap_resolutions:',
      '  - gap: keep bead references typed',
      '    action: already_covered',
    ].join('\n'), { repairWarnings }) as {
      api_contracts: string[]
      gap_resolutions: Array<{ gap: string; action: string }>
    }

    expect(repairWarnings).toContain('Quoted YAML plain scalar values containing colon-space before reparsing.')
    expect(parsed.api_contracts).toEqual([
      'Content-Disposition: attachment; filename=synonyms.json',
    ])
    expect(parsed.gap_resolutions[0]).toEqual({
      gap: 'keep bead references typed',
      action: 'already_covered',
    })
  })

  it.each(['  -  Content-Disposition: attachment; filename=synonyms.json', '  -\tContent-Disposition: attachment; filename=synonyms.json'])(
    'recognizes header-like list scalars after dash whitespace: %s',
    (line) => {
      const repairWarnings: string[] = []
      const parsed = parseYamlOrJsonCandidate(`api_contracts:\n${line}`, { repairWarnings }) as {
        api_contracts: string[]
      }

      expect(parsed.api_contracts).toEqual(['Content-Disposition: attachment; filename=synonyms.json'])
      expect(repairWarnings).toContain('Quoted YAML plain scalar values containing colon-space before reparsing.')
    },
  )

  it('preserves colon-containing scalar list items instead of turning them into mappings', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'values:',
      '  - style:main',
      '  - package:version',
      '  - https://example.test/path',
      '  - C:\\temp\\file.txt',
    ].join('\n'), { repairWarnings }) as { values: string[] }

    expect(parsed.values).toEqual([
      'style:main',
      'package:version',
      'https://example.test/path',
      'C:\\temp\\file.txt',
    ])
    expect(repairWarnings).not.toContain('Repaired YAML mapping keys missing a space after colon before parsing.')
  })

  it('repairs missing list-item mapping separators when an indented child proves the structure', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'items:',
      '  - id:Q01',
      '    title: Example item',
    ].join('\n'), { repairWarnings }) as { items: Array<{ id: string; title: string }> }

    expect(parsed.items).toEqual([{ id: 'Q01', title: 'Example item' }])
    expect(repairWarnings).toContain('Repaired YAML mapping keys missing a space after colon before parsing.')
  })

  it('keeps process command arguments containing colons as strings', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'verification:',
      '  required_commands:',
      '    - mode: process',
      '      program: npm',
      '      args:',
      '        - run',
      '        - style:main',
      '        - test:doc',
      '      cwd: .',
      '      env: {}',
    ].join('\n'), { repairWarnings }) as {
      verification: { required_commands: Array<{ args: unknown[] }> }
    }

    expect(parsed.verification.required_commands[0]?.args).toEqual(['run', 'style:main', 'test:doc'])
    expect(repairWarnings).not.toContain('Repaired YAML mapping keys missing a space after colon before parsing.')
  })

  it('folds wrapped colon-containing list prose through the shared parser', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'acceptance_criteria:',
      '  - `Object.getOwnPropertyDescriptor(fn, approvedProperty)` reports `writable: false`, `enumerable: false`, and',
      '    `configurable: false`.',
      '  - Existing validation remains unchanged.',
    ].join('\n'), { repairWarnings }) as { acceptance_criteria: string[] }

    expect(repairWarnings).toContain('Folded wrapped YAML list scalar text containing colon-space before reparsing.')
    expect(parsed.acceptance_criteria).toEqual([
      '`Object.getOwnPropertyDescriptor(fn, approvedProperty)` reports `writable: false`, `enumerable: false`, and `configurable: false`.',
      'Existing validation remains unchanged.',
    ])
  })

  it('repairs bare primary-key sequence items only when a parser opts in', () => {
    const content = [
      'beads:',
      '  - config-xml-json-marshalling',
      '    title: Implement XML/JSON unmarshalling',
    ].join('\n')
    const repairWarnings: string[] = []

    expect(() => parseYamlOrJsonCandidate(content)).toThrow()

    const parsed = parseYamlOrJsonCandidate(content, {
      sequenceItemPrimaryKeys: {
        beads: { primaryKey: 'id', childKeys: ['title'] },
      },
      repairWarnings,
    }) as { beads: Array<{ id: string; title: string }> }

    expect(parsed.beads[0]).toEqual({
      id: 'config-xml-json-marshalling',
      title: 'Implement XML/JSON unmarshalling',
    })
    expect(repairWarnings).toEqual([
      'Repaired YAML sequence entry under "beads" at line 2: treated bare item "config-xml-json-marshalling" as id before parsing.',
    ])
  })

  it('repairs doubled single-quote wrappers around colon-containing list scalars', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'api_contracts:',
      "  - ''Response includes Content-Disposition: attachment; filename=synonyms.json''",
    ].join('\n'), { repairWarnings }) as {
      api_contracts: string[]
    }

    expect(repairWarnings).toContain('Repaired improperly quoted YAML scalar value.')
    expect(parsed.api_contracts).toEqual([
      'Response includes Content-Disposition: attachment; filename=synonyms.json',
    ])
  })

  it('recovers combined quoted-scalar and colon-scalar near misses in one pass', () => {
    const command = 'node -e "const fs=require(\'fs\');console.error(\'Missing pink tokens: \'+[\'accent\'].join(\',\'))"'
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'beads:',
      '  - id: bead-1',
      '    title: Preserve visible text across combined parser repairs',
      '    prdRefs:',
      '      - EPIC-1 / US-1',
      '    description: Recover multiple safe YAML near-misses without changing their meaning.',
      '    contextGuidance:',
      '      patterns:',
      '        - Keep parser repairs text-preserving.',
      '      anti_patterns:',
      '        - Do not invent missing fields.',
      '    acceptanceCriteria:',
      "      - 'pink' is accepted as a valid theme value in UIState.",
      '      - Parser preserves the original visible scalar text.',
      '    tests:',
      '      - Combined parser regression covers malformed quoted list items plus command scalars.',
      '    testCommands:',
      `      - ${command}`,
    ].join('\n'), { repairWarnings }) as {
      beads: Array<{
        acceptanceCriteria: string[]
        testCommands: string[]
      }>
    }

    expect(repairWarnings).toContain('Repaired improperly quoted YAML scalar value.')
    expect(parsed.beads[0]?.acceptanceCriteria).toEqual([
      '\'pink\' is accepted as a valid theme value in UIState.',
      'Parser preserves the original visible scalar text.',
    ])
    expect(parsed.beads[0]?.testCommands).toEqual([command])
  })

  it('recovers quoted block-scalar indicators while preserving the emitted body text', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'beads:',
      '  - id: bead-1',
      '    title: Recover quoted block scalar indicator',
      '    prdRefs:',
      '      - EPIC-1 / US-1',
      '    description: "|-"',
      '      Edit ui/src/scss/_vars.scss and replace the default token.',
      '      Preserve the emitted body text exactly.',
      '    contextGuidance:',
      '      patterns:',
      '        - Keep parser repairs text-preserving.',
      '      anti_patterns:',
      '        - Do not invent missing fields.',
      '    acceptanceCriteria:',
      '      - Parser accepts the repaired block scalar.',
      '    tests:',
      '      - Structured output parser covers the malformed indicator.',
      '    testCommands:',
      '      - npm run test:server',
    ].join('\n'), { repairWarnings }) as {
      beads: Array<{
        description: string
      }>
    }

    expect(repairWarnings).toContain('Repaired improperly quoted YAML scalar value.')
    expect(parsed.beads[0]?.description).toBe([
      'Edit ui/src/scss/_vars.scss and replace the default token.',
      'Preserve the emitted body text exactly.',
    ].join('\n'))
  })

  it('repairs inner double quotes inside one-line scalars before parsing', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'questions:',
      '  - id: Q06',
      '    answer:',
      '      skipped: false',
      '      selected_option_ids: []',
      '      free_text: "Errors must include `origin: "date"`, `minimum`, and `maximum` metadata."',
    ].join('\n'), { repairWarnings }) as {
      questions: Array<{ answer: { free_text: string } }>
    }

    expect(repairWarnings).toContain('Repaired improperly quoted YAML scalar value.')
    expect(parsed.questions[0]?.answer.free_text).toBe('Errors must include `origin: "date"`, `minimum`, and `maximum` metadata.')
  })

  // `owner: @team` makes each document malformed, so the repairs run over the valid lines beside it.
  it.each([
    ['a comment after an empty value', 'questions: # note: two\n  id: Q1', { questions: { id: 'Q1' } }],
    ['a multi-line quoted value', "a: 'one\n  items: - b'\nb: \"two\n  key:v\"", { a: 'one items: - b', b: 'two key:v' }],
    ['a multi-line quoted free_text', 'free_text: "one\n  two"\nowner: @team\nt: "x" y', { free_text: 'one two', owner: '@team', t: '"x" y' }],
    ['a null free_text', 'skipped: false\nfree_text: null\nowner: @team', { skipped: false, free_text: null, owner: '@team' }],
    ['a blank free_text with a trailing space', 'a:\n  free_text: \n  owner: @team', { a: { free_text: null, owner: '@team' } }],
    ['a bare first key in a list item', 'items:\n  - options:\n      - a\n    owner: @team', { items: [{ options: ['a'], owner: '@team' }] }],
    ['an escaped backslash', 're: "\\\\d+"\nt: "x" y', { re: '\\d+', t: '"x" y' }],
    ['an apostrophe before an invalid escape', "title: don't\nre: \"\\d+\"", { title: "don't", re: '\\d+' }],
    ['backslashes in a plain value', 'cmd: grep "\\d" f\nre: "\\d"', { cmd: 'grep "\\d" f', re: '\\d' }],
    ['a block scalar after an unclosed quote', 't: "abc\nbody: |\n  \\d', { t: 'abc', body: '\\d\n' }],
    ['a quoted union', 'type: "epic" | "user_story"', { type: '"epic" | "user_story"' }],
    ['text that starts and ends with a quoted word', '- "Foo" maps to "Bar"', ['"Foo" maps to "Bar"']],
  ])('keeps %s intact', (_, content, expected) => {
    expect(parseYamlOrJsonCandidate(content)).toEqual(expected)
  })

  it('never invents, drops or rewrites text in a valid document', async () => {
    const text = fc.array(fc.constantFrom(
      'foo', 'questions:', '- id: x', 'a: b', '# note: y', '"q"', "it's", '`code`', '@team', 'key:v', 'items: - a',
      '|', '>', '\\d', 'C:\\dir', '<tag>', '```', 'é', '日本', '[1, 2]', '{a: b}', '---', '\t', '   ',
    ), { minLength: 1, maxLength: 5 }).map((words) => words.join(' '))
    const key = fc.constantFrom('id', 'title', 'questions', 'items', 'notes', 'free_text', 'description')
    const value = fc.letrec<{ node: unknown }>((tie) => ({
      node: fc.oneof({ maxDepth: 3 }, text, fc.array(tie('node'), { maxLength: 3 }), fc.dictionary(key, tie('node'), { maxKeys: 3 })),
    })).node
    // Continuation lines are what the line-based repairs mistake for syntax.
    const scalar = fc.tuple(key, text, text).map(([name, first, second]) =>
      `x_${name}: "${JSON.stringify(first).slice(1, -1)}\n  ${JSON.stringify(second.trim() || 'x').slice(1, -1)}"`)

    await fc.assert(fc.property(fc.dictionary(key.filter((name) => name !== 'free_text'), value, { minKeys: 1, maxKeys: 4 }), scalar, (document, extra) => {
      const content = `${jsYaml.dump(document)}${extra}\n`
      const expected = jsYaml.load(content)
      // A non-string free_text is converted to text on purpose.
      fc.pre(!/free_text:(?:\s*$| \[| \{)/m.test(content))
      expect(parseYamlOrJsonCandidate(content)).toEqual(expected)
      expect(parseYamlOrJsonCandidate(content.replace(/\n/g, '\r\n'))).toEqual(expected)
    }), { seed: 20261225, numRuns: 400 })
  })

  it('repairs unclosed quoted list items before parsing', () => {
    const repairWarnings: string[] = []

    const parsed = parseYamlOrJsonCandidate([
      'scope:',
      '  out_of_scope:',
      '    - "Integration with other date helpers beyond min/max',
      'technical_requirements:',
      '  architecture_constraints:',
      '    - Must extend the existing date schema interface',
    ].join('\n'), { repairWarnings }) as {
      scope: { out_of_scope: string[] }
      technical_requirements: { architecture_constraints: string[] }
    }

    expect(repairWarnings).toContain('Fixed unbalanced YAML quote before reparsing.')
    expect(parsed.scope.out_of_scope).toEqual(['Integration with other date helpers beyond min/max'])
    expect(parsed.technical_requirements.architecture_constraints).toEqual([
      'Must extend the existing date schema interface',
    ])
  })
})

describe.concurrent('cached candidate parsing', () => {
  it('keeps deeply nested valid JSON parseable on repeated calls', () => {
    // Depending on the Node/V8 stack budget, these exercise a cache hit,
    // serialization bypass, or successful serialization followed by a failed read.
    for (const depth of [2000, 3000, 4000]) {
      const content = `${'{"child":'.repeat(depth)}null${'}'.repeat(depth)}`
      for (let call = 0; call < 2; call++) {
        let value = parseYamlOrJsonCandidate(content)
        for (let level = 0; level < depth; level++) value = (value as { child: unknown }).child
        expect(value).toBeNull()
      }
    }
  })

  it('bypasses unkeyable repair options without rejecting valid JSON', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const nestedMappingChildren of [circular, { answer: 1n }]) {
      const options = { nestedMappingChildren } as Parameters<typeof parseYamlOrJsonCandidate>[1]
      expect(parseYamlOrJsonCandidate('{"key_fallback":true}', options)).toEqual({ key_fallback: true })
    }
  })

  it('preserves option order when normalized parent names collide', () => {
    const content = 'parent:\nfirst: 1'
    expect(parseYamlOrJsonCandidate(content, {
      nestedMappingChildren: { PARENT: ['first'], parent: ['second'] },
    })).toEqual({ parent: null, first: 1 })
    expect(parseYamlOrJsonCandidate(content, {
      nestedMappingChildren: { parent: ['second'], PARENT: ['first'] },
    })).toEqual({ parent: { first: 1 } })
  })

  it('keeps distinct lone UTF-16 surrogates in JSON strings separate', () => {
    for (const code of [0xd800, 0xd801, 0xfffd]) {
      const value = String.fromCharCode(code)
      const content = `"${value}"`
      expect(parseYamlOrJsonCandidate(content)).toBe(value)
      expect(parseYamlOrJsonCandidate(content)).toBe(value)
    }
  })

  it('replays repairs even if the first caller did not request warnings', () => {
    const content = 'items:\n  -id: cache-one\n  -id: cache-two'
    const first = parseYamlOrJsonCandidate(content) as { items: { id: string }[] }
    first.items[0]!.id = 'caller edit'
    const repairWarnings = ['existing warning']
    const second = parseYamlOrJsonCandidate(content, { repairWarnings })
    expect(second).toEqual({ items: [{ id: 'cache-one' }, { id: 'cache-two' }] })
    expect(repairWarnings).toEqual([
      'existing warning',
      'Inserted the missing space after a YAML list dash before parsing.',
    ])
    parseYamlOrJsonCandidate(content, { repairWarnings })
    expect(repairWarnings).toHaveLength(2)
    repairWarnings.push('caller-specific warning')
    const nextWarnings: string[] = []
    parseYamlOrJsonCandidate(content, { repairWarnings: nextWarnings })
    expect(nextWarnings).toEqual(['Inserted the missing space after a YAML list dash before parsing.'])
  })

  it('separates nested-mapping repair settings in both call orders', () => {
    for (const child of ['first', 'second']) {
      const content = `answer:\n${child}: true`
      const options = { nestedMappingChildren: { answer: [child] } }
      if (child === 'first') parseYamlOrJsonCandidate(content)
      expect(parseYamlOrJsonCandidate(content, options)).toEqual({ answer: { [child]: true } })
      expect(parseYamlOrJsonCandidate(content)).toEqual({ answer: null, [child]: true })
      expect(parseYamlOrJsonCandidate(content, options)).toEqual({ answer: { [child]: true } })
    }
  })

  it('separates every primary-key repair option and never reuses an opt-in for other callers', () => {
    const content = 'beads:\n  - cache-bead\n    title: Cache test'
    const options = { sequenceItemPrimaryKeys: { beads: { primaryKey: 'id', childKeys: ['title'] } } }
    expect(() => parseYamlOrJsonCandidate(content)).toThrow()
    expect(parseYamlOrJsonCandidate(content, options)).toEqual({ beads: [{ id: 'cache-bead', title: 'Cache test' }] })
    options.sequenceItemPrimaryKeys.beads.primaryKey = 'slug'
    expect(parseYamlOrJsonCandidate(content, options)).toEqual({ beads: [{ slug: 'cache-bead', title: 'Cache test' }] })
    options.sequenceItemPrimaryKeys.beads.childKeys = ['description']
    expect(() => parseYamlOrJsonCandidate(content, options)).toThrow()
    expect(() => parseYamlOrJsonCandidate(content)).toThrow()
  })

  it('keeps terminal-noise recovery opt-in after a successful repair', () => {
    const content = '{"cache_noise":true}\u001b[0m'
    expect(parseYamlOrJsonCandidate(content, { allowTrailingTerminalNoise: true })).toEqual({ cache_noise: true })
    expect(() => parseYamlOrJsonCandidate(content)).toThrow()
    expect(() => parseYamlOrJsonCandidate(content, { allowTrailingTerminalNoise: false })).toThrow()
  })

  it('reports quoted-scalar repair when reserved-indicator repair completes parsing', () => {
    const repairWarnings: string[] = []
    const parsed = parseYamlOrJsonCandidate([
      'api_contracts:',
      "  - ''Response includes Content-Disposition: attachment; filename=synonyms.json''",
      'owner: @team',
    ].join('\n'), { repairWarnings }) as {
      api_contracts: string[]
      owner: string
    }

    expect(parsed).toEqual({
      api_contracts: ['Response includes Content-Disposition: attachment; filename=synonyms.json'],
      owner: '@team',
    })
    expect(repairWarnings).toContain('Repaired improperly quoted YAML scalar value.')
  })

  it.each([
    ['object with nested delimiters and escaped quotes', JSON.stringify({ value: 'close } ] and \\"quote' }), { value: 'close } ] and \\"quote' }],
    ['array root', JSON.stringify([1, { value: '] }' }]), [1, { value: '] }' }]],
    ['quoted string root', JSON.stringify('text with \\"quotes\\", } and ]'), 'text with \\"quotes\\", } and ]'],
    ['number root', '-12.5e2', -1250],
    ['boolean root', 'false', false],
    ['null root', 'null', null],
  ])('trims terminal noise after balanced JSON %s roots', (_, json, expected) => {
    const content = ` \n${json}\u001b[0m`
    const repairWarnings: string[] = []

    expect(parseYamlOrJsonCandidate(content, { allowTrailingTerminalNoise: true, repairWarnings })).toEqual(expected)
    expect(repairWarnings).toContain('Trimmed trailing terminal noise after the complete structured artifact.')
  })

  it.each([
    ['ANSI reset and bracketed paste markers', '\u001b[31m[200~\u001b[0m'],
    ['a terminal paste marker followed by its stray bracket', '[200~['],
    ['a short terminal marker', '[A~'],
  ])('trims terminal control sequences and paste markers after JSON (%s)', (_, noise) => {
    const repairWarnings: string[] = []

    expect(parseYamlOrJsonCandidate(`{"terminal_noise":true}${noise}`, {
      allowTrailingTerminalNoise: true,
      repairWarnings,
    })).toEqual({ terminal_noise: true })
    expect(repairWarnings).toContain('Trimmed trailing terminal noise after the complete structured artifact.')
  })

  it('trims terminal-only lines and inline control sequences after YAML', () => {
    const repairWarnings: string[] = []

    expect(parseYamlOrJsonCandidate('answer: complete\u001b[0m', {
      allowTrailingTerminalNoise: true,
      repairWarnings,
    })).toEqual({ answer: 'complete' })
    expect(parseYamlOrJsonCandidate('answer: complete\n\u001b[0m\n[200~', {
      allowTrailingTerminalNoise: true,
      repairWarnings,
    })).toEqual({ answer: 'complete' })
    expect(repairWarnings).toContain('Trimmed trailing terminal noise after the complete structured artifact.')
  })

  it('ignores trailing control bytes while rejecting malformed or incomplete ANSI escapes', () => {
    const repairWarnings: string[] = []
    expect(parseYamlOrJsonCandidate('{"control_noise":true}\u0001', {
      allowTrailingTerminalNoise: true,
      repairWarnings,
    })).toEqual({ control_noise: true })
    expect(repairWarnings).toContain('Trimmed trailing terminal noise after the complete structured artifact.')

    for (const escape of ['\u001b[\u0019', '\u001b[?']) {
      expect(() => parseYamlOrJsonCandidate(`{"control_noise":true}${escape}`, {
        allowTrailingTerminalNoise: true,
      })).toThrow()
    }
  })

  it('does not treat an unclosed JSON string as a complete artifact before trailing noise', () => {
    expect(() => parseYamlOrJsonCandidate('"unterminated value\u001b[0m', {
      allowTrailingTerminalNoise: true,
    })).toThrow()
  })

  it('does not trim terminal noise after an unbalanced JSON root', () => {
    expect(() => parseYamlOrJsonCandidate('{"items":[1,2]\u001b[0m', {
      allowTrailingTerminalNoise: true,
    })).toThrow()
  })

})

describe.concurrent('getValueByAliases', () => {
  it('matches snake_case aliases against normalized object keys', () => {
    expect(getValueByAliases({
      change_type: 'modified',
      itemType: 'user_story',
      source_interview: 'hash',
    }, ['change_type'])).toBe('modified')
    expect(getValueByAliases({
      change_type: 'modified',
      itemType: 'user_story',
      source_interview: 'hash',
    }, ['item_type'])).toBe('user_story')
    expect(getValueByAliases({
      change_type: 'modified',
      itemType: 'user_story',
      source_interview: 'hash',
    }, ['sourceInterview'])).toBe('hash')
  })

  it('reads a long blank run after an unclosed fence in linear time', () => {
    const start = performance.now()
    const source = `\`\`\`${' \n'.repeat(1500)}x`
    expect(collectStructuredCandidates(source)).toEqual([source])
    // The cubic version took about 12 seconds at this size.
    expect(performance.now() - start).toBeLessThan(5000)
  })
})
