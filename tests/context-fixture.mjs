// T06 acceptance fixture, shared by the Node matrix
// (tests/context-acceptance.test.mjs) and the Electron reader run
// (tests/ui-context-coverage.mjs), so both halves measure the same document:
// one whose value exists only on its last page, one whose value is on its first
// page, and one short enough to be sent whole.
//
// Every head page repeats the question's words, so ranking favours the head and
// only a plan that keeps room for the document end can reach the value below.

export const MARKER = { zh: 'ZR-77', en: 'ZR-88' }
export const QUESTION = {
  zh: 'Zephyr 的停机校验码是多少？',
  en: 'What is the Zephyr outage verification code?',
}
export const PAGES = 14

export const headPage = (number, lang) => (lang === 'en'
  ? `Inspection log ${number}. The Zephyr outage verification code has to be rechecked before every machine move, and the duty engineer writes the code into the record sheet; earlier logs show it drifts with ambient temperature. `.repeat(6)
  : `第 ${number} 次巡检记录。Zephyr 平台的停机校验码需要每次挪机前重新核对，值班人员把 Zephyr 停机校验码填入记录表；历史记录显示 Zephyr 的停机校验码主要随环境温度漂移。`.repeat(5))

export const answerPage = lang => (lang === 'en'
  ? `Appendix C, drill conclusion. This drill confirms the Zephyr outage verification code is ${MARKER.en}; the value is given only in this appendix and in no body page.`
  : `附录 C 演练结论。本次演练确认 Zephyr 的停机校验码为 ${MARKER.zh}；该值只在本附录中给出，正文各页均未记录。`)

/** A document longer than every window in the matrix, with the value at the end. */
export const longPages = (lang = 'zh') => Array.from({ length: PAGES }, (_, index) => ({
  page: index + 1, text: index === PAGES - 1 ? answerPage(lang) : headPage(index + 1, lang),
}))
/** The same document with the value on the first page instead. The remaining
 *  pages are about something else on purpose: the point of the case is where the
 *  answer sits, not how a nearly uniform corpus happens to rank. */
export const headAnswerPages = (lang = 'zh') => [
  { page: 1, text: `${answerPage(lang)}${headPage(1, lang)}` },
  ...Array.from({ length: PAGES - 1 }, (_, index) => ({ page: index + 2, text: unrelatedPage(index + 2, lang) })),
]

/** Filler that shares no term with the question. */
const unrelatedPage = (number, lang) => (lang === 'en'
  ? `Inspection log ${number}. The duty engineer records the handover, the raw temperature readings and the drill procedure so that they can be reviewed later. `.repeat(8)
  : `第 ${number} 次巡检记录。值班人员记录交接流程、温度读数与演练步骤，供复核使用。`.repeat(6))
/** Short enough that the whole document is sent. */
export const shortPages = (lang = 'zh') => [{ page: 1, text: headPage(1, lang) }, { page: 2, text: answerPage(lang) }]

/**
 * The model side of the fixture: answer from the block that carries the
 * document's own value and name its label, so the citation points at the section
 * that was really sent — never at the head because it was the only thing there.
 */
export const replyFor = (lang = 'zh') => body => {
  const sent = String(body.messages?.at(-1)?.content ?? '')
  const found = [...sent.matchAll(/^\[(\d+)\] (?:SOURCE|NOTE|INSIGHT):[^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/gm)]
    .find(match => match[2].includes(MARKER[lang]))?.[1]
  return found ? `附录给出的校验码是 ${MARKER[lang]}。[${found}]` : '本次证据中没有停机校验码的记录。'
}
