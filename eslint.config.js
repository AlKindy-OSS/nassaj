import js from "@eslint/js";
import tseslint from "typescript-eslint";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import { createNodeResolver, importX } from "eslint-plugin-import-x";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import boundaries from "eslint-plugin-boundaries";
import tailwindcss from "eslint-plugin-tailwindcss";
import styleLock from "./eslint-style-lock-plugin.js";
import unusedImports from "eslint-plugin-unused-imports";
import globals from "globals";

// T-2039: native blocking dialogs are banned in src; use confirmDialog/alertDialog
// from src/shared/dialogs (themed, RTL, keyboard-operable). Tests are exempt.
const NATIVE_DIALOG_MESSAGE = "Use confirmDialog/alertDialog from src/shared/dialogs (T-2039).";
const NATIVE_DIALOG_GLOBALS = ["confirm", "alert", "prompt"].map((name) => ({ name, message: NATIVE_DIALOG_MESSAGE }));
const NATIVE_DIALOG_PROPERTIES = ["window", "globalThis", "self"].flatMap((object) =>
  ["confirm", "alert", "prompt"].map((property) => ({ object, property, message: NATIVE_DIALOG_MESSAGE })),
);
const TEST_FILE_GLOBS = ["src/**/*.test.{ts,tsx,js,jsx}", "src/**/*.spec.{ts,tsx,js,jsx}", "src/**/__tests__/**"];

export default tseslint.config(
  {
    // The Claude redaction hook's library is a byte-identical copy of linted server sources
    // (T-1801 M4, ADR-236 §3c); its eslint directives only resolve at the source location.
    ignores: ["dist/**", "node_modules/**", "public/**", "server/assets/claude-hooks/model-secret-redact/lib/**"],
  },
  {
    files: ["src/**/*.{ts,tsx,js,jsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: {
      react,
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
      "import-x": importX,
      tailwindcss,
      "unused-imports": unusedImports,
      styleLock,
    },
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: "detect" } },
    rules: {
      "unused-imports/no-unused-imports": "warn",
      "unused-imports/no-unused-vars": [
        "warn",
        { vars: "all", varsIgnorePattern: "^_", args: "after-used", argsIgnorePattern: "^_" },
      ],
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "react/jsx-key": "warn",
      "react/jsx-no-duplicate-props": "error",
      "react/jsx-no-undef": "error",
      "react/no-children-prop": "warn",
      "react/no-danger-with-children": "error",
      "react/no-direct-mutation-state": "error",
      "react/no-unknown-property": "warn",
      "react/react-in-jsx-scope": "off",
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      "import-x/no-duplicates": "warn",
      "import-x/order": ["warn", { groups: ["builtin","external","internal","parent","sibling","index"], "newlines-between": "always" }],
      "tailwindcss/classnames-order": "warn",
      "tailwindcss/no-contradicting-classname": "warn",
      "tailwindcss/no-unnecessary-arbitrary-value": "warn",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "no-case-declarations": "off",
      "no-control-regex": "off",
      "no-useless-escape": "off",
    },
  },
  {
    files: ["src/**/*.{ts,tsx,js,jsx}"],
    ignores: TEST_FILE_GLOBS,
    rules: {
      "no-restricted-globals": ["error", ...NATIVE_DIALOG_GLOBALS],
      "no-restricted-properties": ["error", ...NATIVE_DIALOG_PROPERTIES],
    },
  },
  // The public share viewer is a sandboxed page isolated from the app (auth token in
  // localStorage on the same origin). It may import only its own files and packages:
  // nothing from src/components, contexts, hooks or any other app module.
  {
    files: ["src/share/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          { group: ["@/*", "../*", "**/components/**", "**/contexts/**"], message: "src/share must not import app code (isolation boundary)." },
          { group: ["react-router", "react-router-dom"], message: "src/share must not use the app router." },
        ],
      }],
      "no-restricted-globals": ["error",
        { name: "localStorage", message: "src/share must not touch storage." },
        { name: "sessionStorage", message: "src/share must not touch storage." },
        { name: "WebSocket", message: "src/share must not open sockets." },
        ...NATIVE_DIALOG_GLOBALS,
      ],
      "no-restricted-properties": ["error",
        { object: "navigator", property: "serviceWorker", message: "src/share must not use service workers." },
        { object: "window", property: "localStorage", message: "src/share must not touch storage." },
        { object: "document", property: "cookie", message: "src/share must not touch cookies." },
        ...NATIVE_DIALOG_PROPERTIES,
      ],
    },
  },
  // The application entry must resolve every runtime identifier before packaging.
  {
    files: ["server/index.js"],
    rules: { "no-undef": "error" },
  },
  // STYLE_LOCK §1 (B-353): hard guard on wiki
  {
    files: ["src/components/wiki/**/*.{ts,tsx,js,jsx}"],
    plugins: { styleLock },
    rules: { "styleLock/no-sub-13px": "error" },
  },
  {
    files: ["server/**/*.{js,ts}"],
    ignores: ["server/**/*.d.ts"],
    plugins: {
      boundaries,
      "import-x": importX,
      "unused-imports": unusedImports,
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
      globals: { ...globals.node },
    },
    settings: {
      "boundaries/include": ["server/**/*.{js,ts}"],
      "import/resolver": {
        typescript: { project: ["server/tsconfig.json"], alwaysTryTypes: true },
        node: { extensions: [".mjs",".cjs",".js",".json",".node",".ts",".tsx"] },
      },
      "import-x/resolver-next": [
        createTypeScriptImportResolver({ project: ["server/tsconfig.json"], alwaysTryTypes: true }),
        createNodeResolver({ extensions: [".mjs",".cjs",".js",".json",".node",".ts",".tsx"] }),
      ],
      "boundaries/elements": [
        { type: "backend-shared-type-contract", pattern: ["server/shared/types.{js,ts}","server/shared/interfaces.{js,ts}"], mode: "file" },
        { type: "backend-shared-utils", pattern: ["server/shared/utils.{js,ts}","server/shared/frontmatter.ts","server/shared/content-addressed-dir.ts","server/shared/peer-delivery-key.js","server/shared/r3-evidence-lexical.ts","server/shared/claude-cli-path.ts","server/shared/cli-executable-path.ts","server/shared/harness-binaries.ts","server/shared/__tests__/harness-binary-fixtures.ts","server/shared/__tests__/sandbox-home.ts","server/shared/__tests__/real-credential-guard.ts","server/shared/__tests__/provider-root-sandbox.ts","server/shared/__tests__/stub-harness-binaries.ts","server/shared/codex-executable.js","server/shared/codex-runtime-compat.js","server/shared/agy-acp-enabled.ts","server/shared/harness-updater-switches.js","server/shared/writer-target.js","server/shared/user-revocation-epoch.js","server/shared/session-id.ts","server/shared/verified-actor-kinds.ts","server/shared/progress-normalize.ts","server/shared/subagent-liveness.ts","server/services/image-signature.js","server/services/svg-sanitizer.js"], mode: "file" },
        { type: "backend-test-fixture", pattern: ["server/shared/tests/*"], mode: "file" },
        { type: "backend-isolation-service", pattern: "server/services/isolation/*", mode: "file" },
        { type: "backend-permission-parity", pattern: "server/services/permission-parity/*", mode: "file" },
        { type: "backend-service-shared", pattern: ["server/services/provider-sharing.js","server/services/agent-sse-ticket.service.js","server/services/system-resource-sampler.service.ts","server/services/update-maintenance-gate.js","server/services/update-writer-lease.js","server/platform/desktop-profile.js","server/platform/desktop-update-gate.js","server/platform/capabilities.js","server/platform/path-checked-open.js","server/platform/owner-only.js","server/platform/shared-entry.js","server/platform/windows-paths.js","server/platform/windows-programs.js","server/platform/windows-opencode.js","server/platform/windows-process-identity.js","server/platform/policy-channel.js","server/platform/kill-tree.js","server/platform/terminal-command.js","server/platform/replace-read-only.js","server/platform/held-files.js"], mode: "file" },
        { type: "backend-legacy-runtime", pattern: ["server/projects.js","server/sessionManager.js","server/utils/runtime-paths.js"], mode: "file" },
        { type: "backend-module", pattern: "server/modules/*", mode: "folder", capture: ["moduleName"] },
      ],
    },
    rules: {
      "unused-imports/no-unused-imports": "warn",
      "unused-imports/no-unused-vars": "off",
      "import-x/no-duplicates": "warn",
      "import-x/order": ["warn", { groups: ["builtin","external","internal","parent","sibling","index"], "newlines-between": "always" }],
      "import-x/no-unresolved": "error",
      "import-x/no-useless-path-segments": "warn",
      "import-x/no-absolute-path": "error",
      eqeqeq: ["warn", "always", { null: "ignore" }],
      "boundaries/dependencies": ["error", {
        default: "allow",
        checkInternals: false,
        rules: [
          { from: { type: "backend-module" }, to: { type: "backend-shared-type-contract" }, disallow: { dependency: { kind: ["value","typeof"] } }, message: "Backend modules may only use `import type` when importing from server/shared/types.ts or server/shared/interfaces.ts." },
          { to: { type: "backend-module" }, disallow: { to: { internalPath: "**" } }, message: "Cross-module imports must go through that module's barrel file (server/modules/<module>/index.ts or index.js)." },
          { to: { type: "backend-module" }, allow: { to: { internalPath: ["index","index.{js,mjs,cjs,ts,tsx}"] } } },
        ],
      }],
      "boundaries/no-unknown": "error",
    },
  },
  {
    // T-2255: the Windows launcher. Its screen runs in a browser page, the rest in Node.
    files: ["desktop/**/*.{js,cjs,mjs}"],
    extends: [js.configs.recommended],
    plugins: { "import-x": importX, "unused-imports": unusedImports },
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "unused-imports/no-unused-imports": "warn",
      "import-x/no-duplicates": "warn",
      "import-x/order": ["warn", { groups: ["builtin","external","internal","parent","sibling","index"], "newlines-between": "always" }],
      eqeqeq: ["warn", "always", { null: "ignore" }],
    },
  },
  {
    // T-1872 qa I4: test fixtures (server/shared/tests) are reachable from tests only.
    files: ["server/**/*.{js,ts}"],
    ignores: ["server/**/*.test.{js,ts}", "server/**/__tests__/**", "server/**/tests/**", "server/**/*.d.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{
        group: ["**/shared/tests/*", "@/shared/tests/*"],
        message: "server/shared/tests holds test-only fixtures; production code must not import them.",
      }] }],
    },
  }
);
