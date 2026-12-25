import { describe, expect, it, vi } from 'vitest'
import {
  extractInterviewQuestionPreviews,
  parseInterviewQuestions,
} from '../interviewQuestions'

describe('shared interview question parsing', () => {
  it('rejects malformed entries inside a structured questions collection', () => {
    const content = [
      'questions:',
      '  - id: Q01',
      '    phase: Foundation',
      '    question: "What problem are we solving?"',
      '  - id: Q02',
      '    phase: Structure',
      '    rationale: "Missing the actual question text."',
    ].join('\n')

    expect(() => parseInterviewQuestions(content)).toThrow(
      /structured questions collection contains malformed entries at 2/,
    )
  })

  it('normalizes question maps, aliases, phases, and IDs', () => {
    const questions = parseInterviewQuestions(JSON.stringify({
      questions: {
        question1: { prompt: '  What outcome matters?  ', category: 'foundation' },
        Q8: { text: 'Where should the work begin?', stage: 'assembly' },
      },
    }))

    expect(questions).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What outcome matters?' },
      { id: 'Q08', phase: 'Assembly', question: 'Where should the work begin?' },
    ])
    expect(extractInterviewQuestionPreviews(JSON.stringify({ questions: { Q10: 'Which path is safest?' } })))
      .toEqual([{ id: 'Q10', question: 'Which path is safest?' }])
  })

  it('uses loose headings and inline metadata when the content is not structured YAML', () => {
    const questions = extractInterviewQuestionPreviews([
      '# Foundation',
      'What outcome matters most?',
      '## Structure',
      '- Q7: Which parts need to connect?',
      '[Assembly] Q09: How will success be checked?',
    ].join('\n'))

    expect(questions).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What outcome matters most?' },
      { id: 'Q07', phase: 'Structure', question: 'Which parts need to connect?' },
      { id: 'Q09', phase: 'Assembly', question: 'How will success be checked?' },
    ])
  })

  it('reports when malformed structured input needed a safe inline repair', () => {
    const onCandidateRepairApplied = vi.fn()
    const questions = parseInterviewQuestions([
      'questions: - id: Q01 phase: foundation question: "What outcome should the flow support?"',
    ].join('\n'), { onCandidateRepairApplied })

    expect(questions).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What outcome should the flow support?' },
    ])
    expect(onCandidateRepairApplied).toHaveBeenCalledTimes(1)
  })

  it('accepts a top-level question array only when the caller enables it', () => {
    const content = JSON.stringify([{ id: 'Q3', phase: 'structure', text: 'What must connect?' }])

    expect(() => parseInterviewQuestions(content)).toThrow('could not parse interview questions')
    expect(parseInterviewQuestions(content, { allowTopLevelArray: true })).toEqual([
      { id: 'Q03', phase: 'Structure', question: 'What must connect?' },
    ])
  })

  it('normalizes raw question strings in an allowed top-level array', () => {
    expect(parseInterviewQuestions(JSON.stringify([
      '[Structure] Question 16: Which parts must connect?',
    ]), { allowTopLevelArray: true })).toEqual([
      { id: 'Q16', phase: 'Structure', question: 'Which parts must connect?' },
    ])
  })

  it('uses inline IDs when a structured question object has no ID field', () => {
    expect(parseInterviewQuestions(JSON.stringify([
      { phase: 'assembly', question: 'Q08: How will the parts fit together?' },
    ]), { allowTopLevelArray: true })).toEqual([
      { id: 'Q08', phase: 'Assembly', question: 'How will the parts fit together?' },
    ])
  })

  it('reads nested question maps and keeps custom phases and IDs', () => {
    expect(parseInterviewQuestions(JSON.stringify({
      items: {
        question3: '[Foundation] What outcome matters?',
        custom: { qid: 'research', section: ' Discovery ', content: 'What evidence is missing?' },
      },
    }))).toEqual([
      { id: 'Q03', phase: 'Foundation', question: 'What outcome matters?' },
      { id: 'research', phase: 'Discovery', question: 'What evidence is missing?' },
    ])
  })

  it('reports malformed entries in strict question maps by key', () => {
    expect(() => parseInterviewQuestions(JSON.stringify({
      questions: {
        Q1: { phase: 'foundation', question: 'What matters?' },
        broken: { rationale: 'No question or phase' },
      },
    }))).toThrow(/malformed entries at broken/)
  })

  it('surfaces invalid YAML when no loose questions can be recovered', () => {
    expect(() => parseInterviewQuestions('questions: [\n')).toThrow(/^Invalid YAML:/)
  })

  it('falls back to loose questions after a malformed YAML wrapper', () => {
    expect(extractInterviewQuestionPreviews([
      'answer: [unterminated',
      '# Assembly',
      '- Q12: How will this be checked?',
    ].join('\n'))).toEqual([
      { id: 'Q12', phase: 'Assembly', question: 'How will this be checked?' },
    ])
  })

  it('closes an unclosed question before the next structured item', () => {
    const onCandidateRepairApplied = vi.fn()
    expect(parseInterviewQuestions([
      'questions:',
      '  - id: Q21',
      '    phase: foundation',
      '    question: "What outcome matters?',
      '',
      '  - id: Q22',
      '    phase: structure',
      '    question: "Which parts connect?"',
    ].join('\n'), { onCandidateRepairApplied })).toEqual([
      { id: 'Q21', phase: 'Foundation', question: 'What outcome matters?' },
      { id: 'Q22', phase: 'Structure', question: 'Which parts connect?' },
    ])
    expect(onCandidateRepairApplied).toHaveBeenCalledTimes(1)
  })

  it('repairs bare phase list entries with a following question field', () => {
    const onCandidateRepairApplied = vi.fn()
    expect(parseInterviewQuestions([
      'questions:',
      '  - foundation',
      '    question: "What outcome matters?"',
      '  - assembly',
      '    prompt: "How should the pieces fit?"',
    ].join('\n'), { onCandidateRepairApplied })).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What outcome matters?' },
      { id: 'Q02', phase: 'Assembly', question: 'How should the pieces fit?' },
    ])
    expect(onCandidateRepairApplied).toHaveBeenCalledTimes(1)
  })

  it('recovers multiline loose questions without consuming the next item', () => {
    expect(extractInterviewQuestionPreviews([
      '# Foundation',
      '- id: Q14',
      'phase: foundation',
      'question: "What outcome should',
      'the first version support?',
      '- id: Q15',
      'phase: structure',
      'question: "How should it connect?"',
    ].join('\n'))).toEqual([
      { id: 'Q14', phase: 'Foundation', question: 'What outcome should the first version support?' },
      { id: 'Q15', phase: 'Structure', question: 'How should it connect?' },
    ])
  })

  it('carries a recovered loose ID to the next bare phase entry', () => {
    expect(extractInterviewQuestionPreviews([
      'invalid: [wrapper',
      '# Foundation',
      '- foundation',
      'question: "What outcome matters? id: Q7 phase: foundation"',
      '- assembly',
      'question: "How will the pieces fit?"',
    ].join('\n'))).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What outcome matters? foundation' },
      { id: 'Q07', phase: 'Assembly', question: 'How will the pieces fit?' },
    ])
  })

  it('uses only indented prose as a loose question continuation', () => {
    expect(extractInterviewQuestionPreviews([
      'invalid: [wrapper',
      'question: What must the first version do?',
      '  phase: Discovery',
      '  before expanding further?',
    ].join('\n'))).toEqual([
      { id: 'Q01', phase: 'Discovery', question: 'What must the first version do? before expanding further?' },
    ])
  })

  it('preserves escaped quotes and skips blank lines while recovering a loose question', () => {
    const questions = extractInterviewQuestionPreviews([
      'invalid: [wrapper',
      '# Foundation',
      'question: "What is the \\"best\\" outcome?',
      '',
      '  before choosing?"',
    ].join('\n'))

    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({ id: 'Q01', phase: 'Foundation' })
    expect(questions[0]?.question).toContain('best')
    expect(questions[0]?.question).toContain('before choosing?')
  })

  it('keeps an apostrophe in an unquoted question without adding a closing quote', () => {
    const onCandidateRepairApplied = vi.fn()
    const content = [
      'questions:',
      '  - id: Q01',
      '    phase: Foundation',
      "    question: What's the main goal?",
      '  - id: Q02',
      '    phase: Structure',
      '    question: "What\'s in scope?"',
    ].join('\n')

    expect(parseInterviewQuestions(content, { onCandidateRepairApplied }).map(({ question }) => question)).toEqual([
      "What's the main goal?",
      "What's in scope?",
    ])
    expect(onCandidateRepairApplied).not.toHaveBeenCalled()
    expect(extractInterviewQuestionPreviews(`invalid: [wrapper\nquestion: What's the main goal?`)).toMatchObject([
      { question: "What's the main goal?" },
    ])
  })

  it.each(['"', "'"])('keeps the phase that follows a question missing its closing %s', (quote) => {
    expect(parseInterviewQuestions([
      'questions:',
      '  - id: Q01',
      `    question: ${quote}What is it?`,
      '    phase: Foundation',
    ].join('\n'))).toEqual([{ id: 'Q01', phase: 'Foundation', question: 'What is it?' }])
  })

  it('keeps an escaped quote at the end of a question missing its closing quote', () => {
    expect(parseInterviewQuestions([
      'questions:', '  - id: Q01', '    phase: Foundation', '    question: "Which label is \\"',
    ].join('\n'))).toEqual([{ id: 'Q01', phase: 'Foundation', question: 'Which label is "' }])
  })

  it('keeps field-like text inside a quoted question that spans lines', () => {
    expect(parseInterviewQuestions([
      'questions:', '  - id: Q01', '    phase: Foundation',
      '    question: "What should happen in each', '      stage: planning, delivery, or review?"',
    ].join('\n'))).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'What should happen in each stage: planning, delivery, or review?' },
    ])
  })

  it('keeps a custom phase that follows a question missing its closing quote', () => {
    expect(parseInterviewQuestions([
      'questions:', '  - id: Q01', '    question: "What is it?', '    phase: Discovery',
    ].join('\n'))).toEqual([{ id: 'Q01', phase: 'Discovery', question: 'What is it?' }])
  })

  it.each([
    ['"Which values should', 'stage: alpha', 'or beta?"', 'Which values should stage: alpha or beta?'],
    ['"What should happen in each', 'stage: planning,', 'delivery, or review?"', 'What should happen in each stage: planning, delivery, or review?'],
  ])('keeps a field-like middle line of a quoted question: %s', (first, middle, last, question) => {
    expect(parseInterviewQuestions([
      'questions:', '  - id: Q01', '    phase: Foundation', `    question: ${first}`, `      ${middle}`, `      ${last}`,
    ].join('\n'))).toEqual([{ id: 'Q01', phase: 'Foundation', question }])
  })

  it('does not merge the next question when items start with their phase', () => {
    expect(parseInterviewQuestions([
      'questions:',
      '  - phase: foundation', '    id: Q01', "    question: 'Which \"mode\" applies?",
      '  - phase: structure', '    id: Q02', '    question: Which port?',
    ].join('\n'))).toEqual([
      { id: 'Q01', phase: 'Foundation', question: 'Which "mode" applies?' },
      { id: 'Q02', phase: 'Structure', question: 'Which port?' },
    ])
  })

  it.each([
    ['a phase-like line', ['Which stage do you mean?', 'stage: Foundation', 'or the roof?']],
    ['a transcript-like line', ['What does this log line mean?', '[error] refused', 'is all it says']],
    ['a dash line', ['Which flag?', '-v', 'or none?']],
  ])('keeps a valid quoted question with %s as written and reports no repair', (_name, lines) => {
    const onCandidateRepairApplied = vi.fn()
    const document = ['questions:', '  - id: Q01', '    phase: Foundation', `    question: "${lines.join('\n      ')}"`].join('\n')
    const expected = [{ id: 'Q01', phase: 'Foundation', question: lines.join(' ') }]

    expect(parseInterviewQuestions(document, { onCandidateRepairApplied })).toEqual(expected)
    expect(parseInterviewQuestions(`Here it is:\n\`\`\`yaml\n${document}\n\`\`\``)).toEqual(expected)
    expect(onCandidateRepairApplied).not.toHaveBeenCalled()
  })

  it.each([
    '2-factor login for everyone?',
    '10:30 or 11:00 for the nightly job?',
    '3.5 seconds or less?',
    'Q1-Q3 or the whole year?',
    '[Admin] pages too?',
    '"Fast" or "cheap"',
  ])('keeps the start and end of a question that only look like metadata: %s', (question) => {
    // The id repeats the leading number, so only the pattern can tell text from metadata.
    const id = /^\d+/.exec(question)?.[0].padStart(2, '0') ?? '01'
    expect(parseInterviewQuestions(JSON.stringify({ questions: [{ id: `Q${id}`, phase: 'Foundation', question }] })))
      .toEqual([{ id: `Q${id}`, phase: 'Foundation', question }])
  })

  it('still strips a number and a phase that repeat the record fields', () => {
    expect(parseInterviewQuestions(JSON.stringify({
      questions: [{ id: 'Q01', phase: 'Foundation', question: '[Foundation] Q1: "Which port?"' }],
    }))).toEqual([{ id: 'Q01', phase: 'Foundation', question: 'Which port?' }])
  })

  it('reads a fenced document past a code block nested in a question', () => {
    expect(parseInterviewQuestions([
      'Here it is:', '```yaml', 'questions:', '  - id: Q01', '    phase: Foundation', '    question: |',
      '      What does this print?', '      ```sh', '      ls', '      ```',
      '  - id: Q02', '    phase: Structure', '    question: Which port?', '```', 'Done.',
    ].join('\n')).map(({ id }) => id)).toEqual(['Q01', 'Q02'])
  })

  it('reads a long blank run after an unclosed fence in linear time', () => {
    const start = performance.now()
    extractInterviewQuestionPreviews(`\`\`\`${' \n'.repeat(1500)}x`)
    // The cubic version took about 20 seconds at this size.
    expect(performance.now() - start).toBeLessThan(5000)
  })

  it('returns no previews for an empty nested question wrapper', () => {
    expect(extractInterviewQuestionPreviews(JSON.stringify({ result: { items: {} } }))).toEqual([])
  })

  it('does not let a complete example win over the answer', () => {
    const doc = (text: string) => `questions:\n  - id: Q01\n    phase: Foundation\n    question: ${text}`
    const jsonExample = JSON.stringify({ questions: [{ id: 'Q01', phase: 'Foundation', question: 'Example?' }] })
    const read = (content: string) => parseInterviewQuestions(content).map(({ question }) => question)

    expect(read(`\`\`\`json\n${jsonExample}\n\`\`\`\n\`\`\`yaml\n${doc('Which API?')}\n\`\`\``)).toEqual(['Which API?'])
    // The answer needs a repair and the older plan after it does not.
    expect(read(`\`\`\`yaml\n${doc('Which API?').replace('- id', '-id')}\n\`\`\`\nWas:\n\`\`\`yaml\n${doc('Old?')}\n\`\`\``)).toEqual(['Which API?'])
  })
})
