export type SectionTuple = [anchor: string, titles: string[], keywords: string]

export interface SearchEntryResult {
  id: string
  title: string
  titles: string[]
  sections?: SectionTuple[]
  match?: Record<string, string[]>
  [key: string]: any
}

export function resolveResultSection<T extends SearchEntryResult>(
  raw: T,
  query: string,
  tokenize: (text: string, fieldName?: string) => string[],
): T
