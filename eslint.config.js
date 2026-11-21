const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  {
    ignores: [
      "dist/**",
      "dist-web/**",
      "dist-mobile/**",
      "dist-electron/**",
      "android/**",
      ".nimi/**",
      "node_modules/**",
      "src/dist/**",
      "*.min.js",
      "build/**",
      "openwhispr-mobile/**", // mobile has its own ESLint configuration
      "src/**", // src has its own config
      "model-registry/compat/**", // frozen copies of released catalog readers
    ],
  },
  // Node source files; the supervised Host and build scripts use ESM below.
  {
    files: ["**/*.{js,cjs,mjs}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: {
        ...globals.node,
        ...globals.commonjs,
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Relaxed rules - catch syntax errors but don't be too strict
      "no-unused-vars": [
        "warn",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_|^event|^err|^error" },
      ],
      "no-console": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-control-regex": "off",
      "no-useless-catch": "off",
      "preserve-caught-error": "off",
      "no-async-promise-executor": "off",
      "prefer-const": "off",
      "no-var": "off",
    },
  },
  {
    files: ["**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
  },
  // The catalog reader's selection helper is an ES module shared with the renderer.
  {
    files: ["model-registry/lib/registrySelection.js"],
    languageOptions: { sourceType: "module" },
  },
];
