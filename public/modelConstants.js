/**
 * Documentation Model Definitions
 * Used by README links and the public API docs.
 */

/**
 * Claude (Anthropic) Models
 */
export const CLAUDE_MODELS = {
  OPTIONS: [
    {
      value: "default",
      label: "Default (recommended)",
      description: "Use the default model (currently Opus 4.7 (1M context)) · $5/$25 per Mtok",
    },
    {
      value: "sonnet",
      label: "Sonnet",
      description: "Sonnet 4.6 · Best for everyday tasks · $3/$15 per Mtok",
    },
    {
      value: "sonnet[1m]",
      label: "Sonnet (1M context)",
      description: "Sonnet 4.6 for long sessions · $3/$15 per Mtok",
    },
    {
      value: "haiku",
      label: "Haiku",
      description: "Haiku 4.5 · Fastest for quick answers · $1/$5 per Mtok",
    },
  ],

  DEFAULT: "default",
};

/**
 * Codex (OpenAI) Models
 */
export const CODEX_MODELS = {
  OPTIONS: [
    { value: "gpt-5.5", label: "gpt-5.5" },
    { value: "gpt-5.4", label: "gpt-5.4" },
    { value: "gpt-5.4-mini", label: "gpt-5.4-mini" },
    { value: "gpt-5.3-codex", label: "gpt-5.3-codex" },
    { value: "gpt-5.2", label: "gpt-5.2" },
  ],

  DEFAULT: "gpt-5.4",
};

/**
 * OpenCode Models
 *
 * OpenCode model ids include the upstream provider prefix.
 */
export const OPENCODE_MODELS = {
  OPTIONS: [
    {
      value: "opencode/big-pickle",
      label: "Big Pickle",
      description: "opencode - opencode/big-pickle",
    },
    {
      value: "opencode/deepseek-v4-flash-free",
      label: "Deepseek V4 Flash Free",
      description: "opencode - opencode/deepseek-v4-flash-free",
    },
    {
      value: "opencode/nemotron-3-super-free",
      label: "Nemotron 3 Super Free",
      description: "opencode - opencode/nemotron-3-super-free",
    },
    {
      value: "anthropic/claude-3-5-haiku-20241022",
      label: "Claude 3.5 Haiku (2024-10-22)",
      description: "anthropic - anthropic/claude-3-5-haiku-20241022",
    },
    {
      value: "anthropic/claude-3-5-haiku-latest",
      label: "Claude 3.5 Haiku Latest",
      description: "anthropic - anthropic/claude-3-5-haiku-latest",
    },
    {
      value: "anthropic/claude-3-5-sonnet-20240620",
      label: "Claude 3.5 Sonnet (2024-06-20)",
      description: "anthropic - anthropic/claude-3-5-sonnet-20240620",
    },
    {
      value: "anthropic/claude-3-5-sonnet-20241022",
      label: "Claude 3.5 Sonnet (2024-10-22)",
      description: "anthropic - anthropic/claude-3-5-sonnet-20241022",
    },
    {
      value: "anthropic/claude-3-7-sonnet-20250219",
      label: "Claude 3.7 Sonnet (2025-02-19)",
      description: "anthropic - anthropic/claude-3-7-sonnet-20250219",
    },
    {
      value: "anthropic/claude-3-haiku-20240307",
      label: "Claude 3 Haiku (2024-03-07)",
      description: "anthropic - anthropic/claude-3-haiku-20240307",
    },
    {
      value: "anthropic/claude-3-opus-20240229",
      label: "Claude 3 Opus (2024-02-29)",
      description: "anthropic - anthropic/claude-3-opus-20240229",
    },
    {
      value: "anthropic/claude-3-sonnet-20240229",
      label: "Claude 3 Sonnet (2024-02-29)",
      description: "anthropic - anthropic/claude-3-sonnet-20240229",
    },
    {
      value: "anthropic/claude-haiku-4-5",
      label: "Claude Haiku 4.5",
      description: "anthropic - anthropic/claude-haiku-4-5",
    },
    {
      value: "anthropic/claude-haiku-4-5-20251001",
      label: "Claude Haiku 4.5 (2025-10-01)",
      description: "anthropic - anthropic/claude-haiku-4-5-20251001",
    },
    {
      value: "anthropic/claude-opus-4-0",
      label: "Claude Opus 4.0",
      description: "anthropic - anthropic/claude-opus-4-0",
    },
    {
      value: "anthropic/claude-opus-4-1",
      label: "Claude Opus 4.1",
      description: "anthropic - anthropic/claude-opus-4-1",
    },
    {
      value: "anthropic/claude-opus-4-1-20250805",
      label: "Claude Opus 4.1 (2025-08-05)",
      description: "anthropic - anthropic/claude-opus-4-1-20250805",
    },
    {
      value: "anthropic/claude-opus-4-20250514",
      label: "Claude Opus 4 (2025-05-14)",
      description: "anthropic - anthropic/claude-opus-4-20250514",
    },
    {
      value: "anthropic/claude-opus-4-5",
      label: "Claude Opus 4.5",
      description: "anthropic - anthropic/claude-opus-4-5",
    },
    {
      value: "anthropic/claude-opus-4-5-20251101",
      label: "Claude Opus 4.5 (2025-11-01)",
      description: "anthropic - anthropic/claude-opus-4-5-20251101",
    },
    {
      value: "anthropic/claude-opus-4-6",
      label: "Claude Opus 4.6",
      description: "anthropic - anthropic/claude-opus-4-6",
    },
    {
      value: "anthropic/claude-opus-4-6-fast",
      label: "Claude Opus 4.6 Fast",
      description: "anthropic - anthropic/claude-opus-4-6-fast",
    },
    {
      value: "anthropic/claude-opus-4-7",
      label: "Claude Opus 4.7",
      description: "anthropic - anthropic/claude-opus-4-7",
    },
    {
      value: "anthropic/claude-opus-4-7-fast",
      label: "Claude Opus 4.7 Fast",
      description: "anthropic - anthropic/claude-opus-4-7-fast",
    },
    {
      value: "anthropic/claude-sonnet-4-0",
      label: "Claude Sonnet 4.0",
      description: "anthropic - anthropic/claude-sonnet-4-0",
    },
    {
      value: "anthropic/claude-sonnet-4-20250514",
      label: "Claude Sonnet 4 (2025-05-14)",
      description: "anthropic - anthropic/claude-sonnet-4-20250514",
    },
    {
      value: "anthropic/claude-sonnet-4-5",
      label: "Claude Sonnet 4.5",
      description: "anthropic - anthropic/claude-sonnet-4-5",
    },
    {
      value: "anthropic/claude-sonnet-4-5-20250929",
      label: "Claude Sonnet 4.5 (2025-09-29)",
      description: "anthropic - anthropic/claude-sonnet-4-5-20250929",
    },
    {
      value: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      description: "anthropic - anthropic/claude-sonnet-4-6",
    },
    {
      value: "openai/gpt-5.2",
      label: "GPT-5.2",
      description: "openai - openai/gpt-5.2",
    },
    {
      value: "openai/gpt-5.3-codex",
      label: "GPT-5.3 Codex",
      description: "openai - openai/gpt-5.3-codex",
    },
    {
      value: "openai/gpt-5.3-codex-spark",
      label: "GPT-5.3 Codex Spark",
      description: "openai - openai/gpt-5.3-codex-spark",
    },
    {
      value: "openai/gpt-5.4",
      label: "GPT-5.4",
      description: "openai - openai/gpt-5.4",
    },
    {
      value: "openai/gpt-5.4-fast",
      label: "GPT-5.4 Fast",
      description: "openai - openai/gpt-5.4-fast",
    },
    {
      value: "openai/gpt-5.4-mini",
      label: "GPT-5.4 Mini",
      description: "openai - openai/gpt-5.4-mini",
    },
    {
      value: "openai/gpt-5.4-mini-fast",
      label: "GPT-5.4 Mini Fast",
      description: "openai - openai/gpt-5.4-mini-fast",
    },
    {
      value: "openai/gpt-5.5",
      label: "GPT-5.5",
      description: "openai - openai/gpt-5.5",
    },
    {
      value: "openai/gpt-5.5-fast",
      label: "GPT-5.5 Fast",
      description: "openai - openai/gpt-5.5-fast",
    },
    {
      value: "openai/gpt-5.5-pro",
      label: "GPT-5.5 Pro",
      description: "openai - openai/gpt-5.5-pro",
    },
  ],

  DEFAULT: "anthropic/claude-sonnet-4-5",
};

/**
 * Ordered provider registry. Display order in documentation.
 */
export const PROVIDERS = [
  { id: "claude", name: "Anthropic", models: CLAUDE_MODELS },
  { id: "codex", name: "OpenAI", models: CODEX_MODELS },
  { id: "opencode", name: "OpenCode", models: OPENCODE_MODELS },
];
