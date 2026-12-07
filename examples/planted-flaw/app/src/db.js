/**
 * Builds a statement for the database driver. Values always travel separately from the SQL text
 * and are referenced as $1, $2, and so on, so user input never becomes SQL.
 */
export function sql(text, values = []) {
  const placeholders = new Set(text.match(/\$\d+/g) ?? []);
  if (placeholders.size !== values.length) {
    throw new Error(`Expected ${placeholders.size} values, got ${values.length}`);
  }
  return { text, values };
}
