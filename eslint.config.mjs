import nextConfig from "eslint-config-next";

const unusedVarsOptions = {
  argsIgnorePattern: "^_",
  varsIgnorePattern: "^_",
  caughtErrorsIgnorePattern: "^_",
  destructuredArrayIgnorePattern: "^_",
  ignoreRestSiblings: true,
};

const eslintConfig = [
  ...nextConfig,
  {
    ignores: [
      ".artifacts/**",
      ".claude/**",
      ".cursor/**",
      ".github/**",
      "convex/_generated/**",
      "packages/desktop/src-tauri/target/**",
      "packages/local/dist/**",
      "playwright-report/**",
      "test-results/**",
      "third_party/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", unusedVarsOptions],
      "no-unreachable": "error",
      "no-debugger": "error",
      "no-constant-binary-expression": "error",
    },
  },
  {
    files: ["**/*.{js,jsx,mjs,cjs}"],
    rules: {
      "no-unused-vars": ["error", unusedVarsOptions],
      "no-unreachable": "error",
      "no-debugger": "error",
      "no-constant-binary-expression": "error",
    },
  },
];

export default eslintConfig;
