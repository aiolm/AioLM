import js from "@eslint/js";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y";
import tseslint from "typescript-eslint";
import { readdirSync } from "node:fs";

const nativeDropdownRestriction = {
  selector: "JSXOpeningElement[name.name=/^(select|datalist)$/]",
  message: "Use the shared CustomSelect for dropdowns (its editable variant for free-text suggestions) instead of native <select> or <datalist>.",
};

// Module boundaries. src/ is split into units: app, shared, one unit per
// feature, styles and testing. A relative import never leaves its unit, and an
// import that crosses units uses the `@/` alias (tsconfig `paths`), so these
// rules read the destination from the specifier at any folder depth.
const featureNames = readdirSync(new URL("./src/features/", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name);

// The only feature-to-feature imports production code may make. Anything else
// belongs in src/shared or is passed down from the app through props.
const featureDependencies = {
  // Benchmark profiles reuse the model-settings profile editor and settings import.
  bench: ["model-settings", "tuning"],
  // MCP server definitions are validated with the MCP feature's rules.
  chat: ["mcp"],
  // The settings dialog composes the runtime-schema and tuning editors.
  "model-settings": ["runtimes", "tuning"],
  // The model list shows tuning option metadata.
  models: ["tuning"],
  // Data deletion clears chat history and indexes; the update section lives in settings.
  settings: ["chat", "updates"],
};

// Each restriction is one regular expression over the import specifier. It is
// checked on `import`/`export ... from` (no-restricted-imports) and on dynamic
// `import()` and `typeof import()` types (no-restricted-syntax), which
// no-restricted-imports does not see.
const restriction = (regex, message) => ({ regex, message });
const unitNames = ["app", "shared", "features", "testing", "styles"];
const importStyle = (unitAlias, leavingNames) => [
  restriction(`^(\\.\\./)+(${leavingNames.join("|")})(/|$)`, "Relative imports stay inside their unit (app, shared, or one feature); import other units through `@/`."),
  restriction(`^@/${unitAlias}/`, "Import files of the same unit with relative paths."),
];
const unitStyle = {
  app: importStyle("app", unitNames),
  shared: importStyle("shared", unitNames),
  ...Object.fromEntries(featureNames.map((name) => [name, importStyle(`features/${name}`, [...unitNames, ...featureNames])])),
};
const otherFeatures = (name) => {
  const allowed = featureDependencies[name] ?? [];
  return restriction(
    `^@/features/(?!(${[name, ...allowed].join("|")})/)`,
    allowed.length
      ? `This feature may import only ${allowed.join(", ")} among other features (see featureDependencies); move shared logic to src/shared.`
      : "This feature does not import other features (see featureDependencies); move shared logic to src/shared.",
  );
};
const productionLayers = {
  app: [restriction("^@/testing/", "Production app code does not import test helpers.")],
  shared: [restriction("^@/(app|features|testing)/", "Shared modules stay independent of the app shell, features and test helpers.")],
  ...Object.fromEntries(featureNames.map((name) => [name, [
    restriction("^@/(app|testing)/", "Features receive app callbacks through props and use shared modules instead of the app shell or test helpers."),
    otherFeatures(name),
  ]])),
};
const unitFiles = {
  app: "src/app",
  shared: "src/shared",
  ...Object.fromEntries(featureNames.map((name) => [name, `src/features/${name}`])),
};
const selectorRegex = (regex) => `/${regex.replaceAll("/", "\\/")}/`;
const syntaxSelectors = (restrictions) => restrictions.flatMap(({ regex, message }) => [
  { selector: `ImportExpression[source.value=${selectorRegex(regex)}]`, message },
  { selector: `TSImportType[source.value=${selectorRegex(regex)}]`, message },
]);
const restrictedImports = (restrictions) => ["error", { patterns: restrictions.map(({ regex, message }) => ({ regex, caseSensitive: true, message })) }];
const moduleBoundaries = Object.entries(unitFiles).flatMap(([unit, folder]) => {
  const production = [...unitStyle[unit], ...productionLayers[unit]];
  // Features load other features only through the app, which composes the pages.
  const dynamicFeatureLoads = featureNames.includes(unit)
    ? [{ selector: `ImportExpression[source.value=${selectorRegex(`^@/features/(?!${unit}/)`)}]`, message: "Features do not load other features dynamically; the app composes feature pages." }]
    : [];
  return [
    {
      files: [`${folder}/**/*.{ts,tsx}`],
      ignores: ["**/*.test.{ts,tsx}"],
      rules: {
        "no-restricted-imports": restrictedImports(production),
        "no-restricted-syntax": ["error", nativeDropdownRestriction, ...dynamicFeatureLoads, ...syntaxSelectors(production)],
      },
    },
    // Tests may reach into any unit to arrange fixtures, but keep the same import style.
    {
      files: [`${folder}/**/*.test.{ts,tsx}`],
      rules: {
        "no-restricted-imports": restrictedImports(unitStyle[unit]),
        "no-restricted-syntax": ["error", ...syntaxSelectors(unitStyle[unit])],
      },
    },
  ];
});

export default [
  {
    ignores: ["dist/**", "packages/*/dist/**", "**/node_modules/**", "src-tauri/**", "*.config.js"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ["src/**/*.{ts,tsx}", "tests/**/*.ts"],
  })),
  {
    files: ["src/**/*.{ts,tsx}", "tests/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-explicit-any": "error",
      // Async test doubles deliberately retain the promise-returning API without awaiting.
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { react, "react-hooks": reactHooks },
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: {
        window: "readonly", document: "readonly", navigator: "readonly", localStorage: "readonly",
        fetch: "readonly", setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly",
        clearInterval: "readonly", console: "readonly", performance: "readonly", crypto: "readonly",
        URL: "readonly", URLSearchParams: "readonly", AbortController: "readonly", AbortSignal: "readonly",
        TextDecoder: "readonly", TextEncoder: "readonly", ReadableStream: "readonly", Headers: "readonly",
        Request: "readonly", Response: "readonly", FormData: "readonly", Blob: "readonly",
        FileReader: "readonly", matchMedia: "readonly", requestAnimationFrame: "readonly",
      },
    },
    settings: { react: { version: "detect" } },
    rules: {
      // The recommended preset also carries the React Compiler rules, and this
      // app does not use the compiler.
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "react/jsx-no-target-blank": "error",
      "react/prop-types": "off",
      "no-console": ["warn", { allow: ["warn", "error"] }],
      "no-debugger": "error",
      "no-control-regex": "off",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    ...jsxA11y.flatConfigs.recommended,
    files: ["src/**/*.tsx"],
    settings: { "jsx-a11y": { components: { CustomSelect: "select", Switch: "button" } } },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      // Named scrolling regions retain keyboard access in older WebViews.
      "jsx-a11y/no-noninteractive-tabindex": ["error", { tags: [], roles: ["tabpanel", "region"], allowExpressionValues: true }],
      "jsx-a11y/label-has-associated-control": ["error", { depth: 5 }],
      // Safari drops list semantics when visual list markers are removed.
      "jsx-a11y/no-redundant-roles": ["error", { nav: ["navigation"], ol: ["list"], ul: ["list"], li: ["listitem"] }],
    },
  },
  {
    files: ["src/features/chat/components/composer/MediaPreview.tsx"],
    rules: {
      // Local user media previews have no caption-track source.
      "jsx-a11y/media-has-caption": "off",
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly", console: "readonly", Buffer: "readonly", global: "readonly",
        URL: "readonly", URLSearchParams: "readonly", TextEncoder: "readonly", TextDecoder: "readonly",
        setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
        setImmediate: "readonly", clearImmediate: "readonly", queueMicrotask: "readonly",
        fetch: "readonly", Headers: "readonly", Request: "readonly", Response: "readonly",
        AbortController: "readonly", AbortSignal: "readonly", structuredClone: "readonly",
        atob: "readonly", btoa: "readonly", performance: "readonly",
      },
    },
    rules: {
      // Older scripts may keep explicit global comments alongside these defaults.
      "no-redeclare": ["error", { builtinGlobals: false }],
    },
  },
  {
    files: ["src/**/*.tsx"],
    ignores: ["**/*.test.tsx", "src/testing/**"],
    rules: {
      "no-restricted-syntax": ["error", nativeDropdownRestriction],
    },
  },
  {
    files: ["scripts/**/*.ts", "tests/direct/**/*.ts", "vite.config.ts"],
    languageOptions: {
      globals: {
        process: "readonly", console: "readonly", globalThis: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["packages/benchmark-contracts/**/*.{ts,mjs}"],
    languageOptions: { globals: { process: "readonly", console: "readonly", URL: "readonly", TextEncoder: "readonly", Buffer: "readonly" } },
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["**/src/shared/**", "**/app/**", "**/features/**", "@/**", "@tauri-apps/*", "react"], message: "Benchmark contracts must build independently of the desktop application." }] }],
      "no-control-regex": "off",
    },
  },
  ...moduleBoundaries,
];
