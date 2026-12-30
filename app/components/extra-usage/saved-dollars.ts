/**
 * Input text for a saved dollar setting. Settings are stored as whole points,
 * so a saved $5 reads back as 4.99995 and would otherwise reopen as "4".
 */
export const savedDollarsText = (dollars: number): string =>
  String(Math.round(dollars * 100) / 100);
