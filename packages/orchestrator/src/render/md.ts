/** Escapes a value for a Markdown table cell. */
export function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replaceAll("|", "\\|").trim();
}

export function bullets(items: string[], empty: string): string[] {
  return items.length > 0 ? items.map((i) => `- ${i}`) : [empty];
}
