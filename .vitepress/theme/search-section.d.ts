export type SectionTuple = [anchor: string, titles: string[], keywords: string]

export interface SearchEntryResult {
  id: string
  title: string
  titles: string[]
  sections?: SectionTuple[]
  match?: Record<string, string[]>
  [key: string]: any
}

export const TRAILING_SECTION_PHRASE_RE_SOURCE: string
export const TRAIN_INTENT_RE_SOURCE: string

export function resolveResultSection<T extends SearchEntryResult>(
  raw: T,
  query: string,
  tokenize: (text: string, fieldName?: string) => string[],
): T
