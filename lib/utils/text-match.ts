/**
 * Case-insensitive match in the browser's language, then in plain form. Turkish
 * lowercases I to dotless ı, so a typed "info" would otherwise miss "INFO".
 */
export const includesIgnoringCase = (text: string, query: string): boolean =>
  text.toLocaleLowerCase().includes(query.toLocaleLowerCase()) ||
  text.toLowerCase().includes(query.toLowerCase());
