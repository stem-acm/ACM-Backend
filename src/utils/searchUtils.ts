import { and, type Column, ilike, or, type SQL } from 'drizzle-orm';

/** Escapes the LIKE wildcards so that `%`, `_` and `\` match as plain characters. */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

/**
 * Builds the condition of a free-text search: the text is split into words, and every word
 * must appear, case-insensitive, in at least one of the columns. A full name such as
 * "Loan Auditcheck" thus matches a first name and a last name stored in two columns.
 * Returns undefined when the text has no word.
 */
export function searchCondition(
  search: string | undefined,
  columns: (Column | SQL)[]
): SQL | undefined {
  const terms = search?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (terms.length === 0) return undefined;
  return and(
    ...terms.map((term) => {
      const pattern = `%${escapeLike(term)}%`;
      return or(...columns.map((column) => ilike(column, pattern)));
    })
  );
}
