// Simple mock for shiki / shiki/core / shiki/engine/javascript / shiki/langs/* / shiki/themes/*
export const bundledLanguages = {};
export const bundledLanguagesAlias = {};
export const bundledLanguagesBase = {};
export const bundledLanguagesInfo = [
  { id: "javascript", aliases: ["js"] },
  { id: "typescript", aliases: ["ts"] },
  { id: "python", aliases: ["py"] },
  { id: "bash", aliases: ["sh", "shell"] },
];

export const createHighlighter = jest.fn();
export const getHighlighter = jest.fn();

export const createJavaScriptRegexEngine = jest.fn(() => ({}));

export const createHighlighterCore = jest.fn(async () => {
  const loadedLanguages = new Set<string>();
  return {
    getLoadedLanguages: () => Array.from(loadedLanguages),
    loadLanguage: async (lang: unknown) => {
      if (typeof lang === "string") {
        loadedLanguages.add(lang);
      } else if (Array.isArray(lang)) {
        for (const item of lang) {
          if (item && typeof item === "object" && "name" in item) {
            loadedLanguages.add(String((item as { name: unknown }).name));
          }
        }
      } else if (lang && typeof lang === "object" && "name" in lang) {
        loadedLanguages.add(String((lang as { name: unknown }).name));
      }
    },
    codeToTokens: (code: string) => ({
      fg: "#eef0f9",
      bg: "#17191e",
      tokens: code
        .split("\n")
        .map((line) =>
          line.length > 0
            ? [{ content: line, offset: 0, color: "#54B9FF", fontStyle: 0 }]
            : [],
        ),
    }),
  };
});

const mockShiki = {
  name: "houston",
  bundledLanguages,
  bundledLanguagesAlias,
  bundledLanguagesBase,
  bundledLanguagesInfo,
  createHighlighter,
  createHighlighterCore,
  createJavaScriptRegexEngine,
  getHighlighter,
};

export default mockShiki;
