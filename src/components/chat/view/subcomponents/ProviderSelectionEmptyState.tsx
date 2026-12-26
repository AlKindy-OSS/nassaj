import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, KeyRound, RefreshCw, Settings, Star } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";

import { useAntigravityActiveModel } from "../../hooks/useAntigravityActiveModel";
import { useNewChatLocalBlocks } from "../../hooks/useNewChatLocalBlocks";
import type { EngineProvider } from "../../hooks/engineProviderSession";
import type { ProviderModelStatus } from "../../hooks/providerModelOffers";
import { usePaletteOps } from "../../../../contexts/PaletteOpsContext";
import { useOptionalAuth } from "../../../auth";
import { disabledOf } from "../../../harness-choice/harnessChoice";
import { harnessSaveFailureKey } from "../../../harness-choice/harnessSaveFailure";
import { useHarnessAvailability, type HarnessSaveFailure } from "../../../settings/hooks/useHarnessAvailability";
import { useUnifiedKeysEnabled } from "../../../provider-auth/hooks/useLinkMode";
import { useVendorKeyStatuses } from "../../../provider-auth/hooks/useVendorKeyStatuses";
import {
  isVendorProvider,
} from "../../../provider-auth/vendorProviders";
import { isProviderGloballyDisabled } from "../../../../../shared/disabledProviders";
import { sortByHarnessOrder } from "../../../../../shared/harnessOrder";
import { ELIGIBLE_ENGINE_PROVIDERS, engineProviderLabel, isEngineProviderEligible } from "../../../../../shared/engineProviders";
import { accountTraitsOf } from "../../../../../shared/harness-capabilities.contract";
import { LOCAL_ENGINE, isLocalModelId } from "../../../../../shared/localEngine";
import SessionProviderLogo from "../../../llm-logo-provider/SessionProviderLogo";
import type {
  ActiveBodyProvider,
  ProjectSession,
  LLMProvider,
  ProviderModelsDefinition,
} from "../../../../types/app";
import {
  DSH_FALLBACK_MODELS,
  PLACEHOLDER_FALLBACK_MODELS,
  type FallbackCatalogProvider,
} from "../../../../constants/providerModelFallbacks";
import type { ProviderAuthStatusMap } from "../../../provider-auth/types";
import type { SettingsDeepLink } from "../../../settings/types/types";
import { isProviderVisible, isProviderDisabled } from "../../../provider-auth/providerAuthFilter";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  Card,
} from "../../../../shared/view/ui";
import { getProviderDisplayName } from "../../constants/providerCapabilities";

import { useAccountsInUse } from "../../../credential-switch/useAccountsInUse";
import { isolateBidi } from "../../../quick-settings-panel/subscriptionHelpers";

import DshSelectionDisclosure from "./DshSelectionDisclosure";

import {
  readCollapsedMap,
  writeCollapsedMap,
  resolveExpandedNoSearch,
  type CollapsedMap,
} from "./providerGroupCollapse";
import {
  bodyCredentialDestination,
  rowsForBody,
  type CredentialDestination,
  type PickerRow,
} from "./modelPickerRows";
import { isFavorite, resolveFavoriteRows } from "./modelFavorites";
import LocalModelPickerBlocks from "./LocalModelPickerBlocks";
import ModelListNotice from "./ModelListNotice";
import {
  isLocalBody,
  localModelLabel,
  localServerForModel,
  type LocalBody,
  type LocalPickerRow,
} from "./localOverlayRows";
import { localServerText } from "./localModelText";
import { useFavoriteModels } from "../../../../hooks/useFavoriteModels";
import {
  isHarnessOffered,
  refreshHarnessAvailability,
} from "../../../../stores/harnessAvailabilityStore";

// Globally disabled providers (T-864, shared/disabledProviders.ts) never make
// it into the picker: the full list stays here for upstream-sync friendliness
// and the filter below drops the disabled ids. Groups follow the one harness
// order (`shared/harnessOrder.ts`).
export const ALL_PROVIDER_META: { id: ActiveBodyProvider; name: string }[] = sortByHarnessOrder([
  { id: "claude", name: "Anthropic" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity (agy)" },
  { id: "opencode", name: "OpenCode" },
  { id: "deepseek", name: "DeepSeek" },
  { id: "glm", name: "GLM" },
  { id: "dsh", name: "DeepSeek Harness" },
], (meta) => meta.id);

const PROVIDER_META = ALL_PROVIDER_META.filter((meta) => !isProviderGloballyDisabled(meta.id));

/**
 * ADR-258 A1: the groups a new conversation may pick — the static list minus
 * every harness the owner turned off on this node.
 */
export function pickerProviderMeta(enabled: readonly string[]): typeof PROVIDER_META {
  return PROVIDER_META.filter((meta) => isHarnessOffered(meta.id, enabled));
}

/**
 * English fallbacks for the engine sentence on every row (B-245). Kept beside
 * the picker rather than inside modelPickerRows.ts so that module stays free of
 * presentation, and so a missing translation degrades to a true sentence rather
 * than a raw key.
 */
const ENGINE_LINE_FALLBACK: Record<string, string> = {
  subscription: "via {{engine}} · your subscription",
  native: "via {{engine}} · its own engine",
  apiKey: "via {{engine}} · API key",
  yourKey: "via {{host}} · your key",
  zen: "via OpenCode Zen · needs a balance",
  needsKey: "via {{host}} · add a {{engine}} key",
  upstream: "via {{engine}}",
};

/**
 * الرابط العميق لإدخال اعتمادٍ ينقص — **وجهةٌ واحدة لكل مفتاح** (‏B-413 ثم
 * T-1219).
 *
 * كان الموضعان أدناه يرسلان `agent: group.id`، أي الجسم الذي يُعرض الصفّ تحته.
 * وهو صحيحٌ للجسم الذي يملك مفتاحه، وخاطئٌ تماماً للمحرّك: صفّ «أضف مفتاح GLM»
 * يعيش تحت مجموعة Claude ومفتاحه ملكُ Z.AI. فأُشتقّت الوجهة من الشركة، وكانت
 * تنقسم بين حساب وكيلٍ وتبويب المورّدين بحسب مَن يملك بلاطةً ظاهرة.
 *
 * وT-1219 أسقط القسمة: لا حقلَ إدخالٍ خارج تبويب «المورّدون والاعتمادات»، فكلّ
 * وجهةٍ هو. ويبقى الفرق بين الفرعين فرقاً حقيقياً لا شكلياً: **موضعٌ معروف**
 * يَعِد بحقلٍ ينتظره هناك، و**موضعٌ مجهول** لا شركة له في الكتالوج فلا يُوعَد
 * بحقلٍ أصلاً — يُفتح حسابُ الوكيل حيث حالتُه ومسارُ تسجيل دخوله.
 */
function credentialDeepLink(
  destination: CredentialDestination | null | undefined,
  fallbackAgent: ActiveBodyProvider,
): SettingsDeepLink {
  if (!destination) {
    // لا شركة معروفة لهذا الموضع: لا مفتاحَ يُوعَد به — حساب المجموعة نفسها.
    return { tab: 'agents', agent: fallbackAgent, category: 'account' };
  }
  return { tab: 'vendors', companyId: destination.companyId };
}

const MOD_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

type ProviderSelectionEmptyStateProps = {
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (next: LLMProvider) => void;
  /** Active "Claude engine on a vendor endpoint" selection (ADR-037), or null. */
  engineProvider: EngineProvider;
  /** Sets/clears the engine provider; used to clear it when a plain model is picked. */
  setEngineProvider: (next: EngineProvider) => void;
  /** Selects the Claude engine routed through a vendor endpoint + a vendor model. */
  onSelectClaudeEngineProvider: (vendor: NonNullable<EngineProvider>, model: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  claudeModel: string;
  setClaudeModel: (model: string) => void;
  codexModel: string;
  setCodexModel: (model: string) => void;
  antigravityModel: string;
  setAntigravityModel: (model: string) => void;
  opencodeModel: string;
  setOpenCodeModel: (model: string) => void;
  kimiModel: string;
  setKimiModel: (model: string) => void;
  deepseekModel: string;
  setDeepSeekModel: (model: string) => void;
  glmModel: string;
  setGlmModel: (model: string) => void;
  /** T-2086/ADR-224: DeepSeek Harness model (static catalog). */
  dshModel?: string;
  setDshModel?: (model: string) => void;
  /** Complete lists, live or fallback: names the model in use. */
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  /** The lists a member may pick from (B-2133). Without it, `providerModelCatalog`. */
  offeredModelCatalog?: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelStatus?: Partial<Record<LLMProvider, ProviderModelStatus>>;
  onRetryProviderModels?: (provider: LLMProvider) => Promise<void>;
  providerModelsLoading: boolean;
  providerModelsRefreshing: boolean;
  providerAuthStatus: ProviderAuthStatusMap;
  /** إعادة تحميل كتالوج النماذج بدون bypassCache — يُستدعى عند فتح المنتقي. */
  onRefreshProviderModels: () => Promise<void>;
  onHardRefreshProviderModels: () => Promise<void> | void;
  /** @param force When true, bypasses the 30-second TTL on the caller side. */
  onRefreshAuthStatus: (force?: boolean) => Promise<void>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  /** Opens settings, optionally deep-linking to a specific agent/category (B-256). */
  onShowSettings?: (dest?: SettingsDeepLink) => void;
};

const NO_STATUS: Partial<Record<LLMProvider, ProviderModelStatus>> = {};
const retryNothing = async () => {};

/** The refresh button frees itself by then even if the server never answers about accounts. */
const REFRESH_BUSY_LIMIT_MS = 30_000;

type ProviderGroup = {
  id: ActiveBodyProvider;
  name: string;
  models: { value: string; label: string; description?: string }[];
};

function getModelConfig(
  p: LLMProvider,
  catalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>,
): ProviderModelsDefinition {
  const entry = catalog[p];
  return entry ?? { OPTIONS: [], DEFAULT: "" };
}

function getCurrentModel(
  p: LLMProvider,
  models: Record<FallbackCatalogProvider, string>,
): string | undefined {
  return models[p as FallbackCatalogProvider];
}

/**
 * Clickable, keyboard-operable disclosure header for a model-picker group
 * (T-871). The WHOLE header toggles the group; the chevron rotates to the
 * inline-start on collapse (RTL-aware) and stays pointing down when open.
 *
 * It intentionally does NOT use cmdk's `heading` prop: that node is rendered
 * `aria-hidden`, so an interactive control inside it would fail WCAG
 * (aria-hidden-focus). Rendered as the group's first child instead, it is a
 * normal focusable button; cmdk still hides the whole group (header included)
 * when a search matches none of its items.
 */
function CollapsibleGroupHeader({
  expanded,
  onToggle,
  action,
  children,
}: {
  expanded: boolean;
  onToggle: () => void;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_1.75rem] items-center">
      <button
        type="button"
        onClick={onToggle}
        onKeyDown={(e) => {
          // cmdk's root keydown also handles Enter (it selects the highlighted
          // item). Stop it here so activating the header ONLY toggles the group
          // instead of also picking a model.
          if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
            e.stopPropagation();
          }
        }}
        aria-expanded={expanded}
        className={[
          "col-span-full row-start-1 grid w-full grid-cols-subgrid items-center rounded-sm px-2 py-1.5",
          // design-ok: uppercase/tracking-wider intentionally omitted — Arabic
          // text (e.g. "المفضّلة") breaks when letter-spacing is applied to
          // connected script. Latin provider names remain readable without it.
          "text-xs font-medium text-muted-foreground",
          "transition-colors hover:bg-accent/40 hover:text-foreground focus:outline-none",
          "focus-visible:ring-2 focus-visible:ring-ring",
        ].join(" ").trim()}
      >
        <span className="flex min-w-0 items-center gap-1.5">{children}</span>
        <ChevronDown
          className={[
            "col-start-3 h-3.5 w-3.5 justify-self-end transition-transform duration-150",
            expanded ? "" : "-rotate-90 rtl:rotate-90",
          ].join(" ").trim()}
          aria-hidden="true"
        />
      </button>
      {action}
    </div>
  );
}

export default function ProviderSelectionEmptyState({
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  engineProvider,
  setEngineProvider,
  onSelectClaudeEngineProvider,
  textareaRef,
  claudeModel,
  setClaudeModel,
  codexModel,
  setCodexModel,
  antigravityModel,
  setAntigravityModel,
  opencodeModel,
  setOpenCodeModel,
  kimiModel,
  setKimiModel,
  deepseekModel,
  setDeepSeekModel,
  glmModel,
  setGlmModel,
  dshModel = DSH_FALLBACK_MODELS.DEFAULT,
  setDshModel,
  providerModelCatalog,
  offeredModelCatalog = providerModelCatalog,
  providerModelStatus = NO_STATUS,
  onRetryProviderModels = retryNothing,
  providerModelsLoading,
  providerModelsRefreshing,
  providerAuthStatus,
  onRefreshProviderModels,
  onHardRefreshProviderModels,
  onRefreshAuthStatus,
  setInput,
  onShowSettings,
}: ProviderSelectionEmptyStateProps) {
  const { t } = useTranslation("chat");
  const { openSettings } = usePaletteOps();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [failure, setFailure] = useState<HarnessSaveFailure | null>(null);
  // ADR-030: gate the three hosted vendor providers in the picker behind a
  // configured API key. Fetch existence only (never the value).
  // `refresh` is destructured deliberately: the hook only fetches on mount, and
  // this dialog outlives a trip to Settings. Dropping it left a saved key
  // invisible here until a full remount — the row stayed locked after a
  // successful save, and the CTA led back to the same locked row (T-1139).
  const { statuses: vendorKeyStatuses, refresh: refreshVendorKeys } = useVendorKeyStatuses();
  // ADR-200 S9: with the unified key mode on, the picker lists only runnable
  // cells — an unlinked vendor is absent, not greyed. Off: the locked CTA stays.
  const hideUnlinked = useUnifiedKeysEnabled();
  // ADR-227 / T-2107, T-2108: the member's own local servers under Claude, Codex
  // and DeepSeek Harness.
  const { overlays: localOverlays, blocks: localBlocks } = useNewChatLocalBlocks({
    dialogOpen,
    pendingLocal: {
      claude: engineProvider === LOCAL_ENGINE,
      codex: isLocalModelId(codexModel),
      dsh: isLocalModelId(dshModel),
    },
  });
  const localOverlay = localOverlays.claude;

  // Per-user favourites — stored server-side in user_ui_preferences, no
  // localStorage. isLoading hides the group until the first GET resolves so
  // we don't flash an empty favourites section on every dialog open.
  const { favorites, handleToggleFavorite, isLoading: favoritesLoading } = useFavoriteModels();

  // Tracks whether this component's own refresh cycle is in progress.
  // Used to correctly disable the refresh button while both models AND auth
  // status are fetching (providerModelsRefreshing only covers the models half).
  const [isLocalRefreshing, setIsLocalRefreshing] = useState(false);
  // Prevents launching a second concurrent refresh (e.g. rapid double-click).
  const refreshInFlightRef = useRef(false);
  // The refresh of an opened dialog, apart from the button's: a press during it must go through.
  const openRefreshInFlightRef = useRef(false);

  // T-871: per-group collapse state for the picker. `searchQuery` mirrors the
  // cmdk search box (uncontrolled — we only observe it) so an active search can
  // override collapse; `collapsedMap` is the persisted `{ [groupId]: collapsed }`
  // preference, seeded once from localStorage. Neither touches the provider/model
  // selection state (owned elsewhere) or the installed/authenticated filtering.
  const [searchQuery, setSearchQuery] = useState("");
  const isSearching = searchQuery.trim().length > 0;
  const [collapsedMap, setCollapsedMap] = useState<CollapsedMap>(() =>
    readCollapsedMap(typeof window !== "undefined" ? window.localStorage : null),
  );

  // Flip and persist one group's collapse. `currentExpandedNoSearch` is the
  // group's effective open state ignoring search, so storing it as the new
  // COLLAPSED flag toggles the group (open→collapsed, collapsed→open).
  const toggleGroup = useCallback((groupId: string, currentExpandedNoSearch: boolean) => {
    setCollapsedMap((prev) => {
      const next = { ...prev, [groupId]: currentExpandedNoSearch };
      writeCollapsedMap(next, typeof window !== "undefined" ? window.localStorage : null);
      return next;
    });
  }, []);

  // Trigger a refresh when the dialog opens (non-forced: TTL applies because
  // opening the picker is not an explicit user refresh). Auth status and vendor
  // keys are refreshed as before; the model catalog is also refreshed so the
  // user sees an up-to-date list without pressing the manual refresh button.
  // The catalog call is ordinary (no bypassCache): if the server cache is warm
  // it returns instantly; if it is stale it serves the old entry and reloads in
  // the background (stale-while-revalidate). `openRefreshInFlightRef` blocks
  // concurrent calls — e.g. rapid open/close — without duplicating that guard.
  useEffect(() => {
    if (!dialogOpen) return;
    setFailure(null);
    if (openRefreshInFlightRef.current) return;
    openRefreshInFlightRef.current = true;
    Promise.all([onRefreshProviderModels(), onRefreshAuthStatus(), refreshVendorKeys()])
      .catch(() => {
        // Each individual refresh handles its own errors internally; swallow here
        // to keep the in-flight guard reset even when one function rejects.
      })
      .finally(() => {
        openRefreshInFlightRef.current = false;
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen]);

  const handleRefreshClick = useCallback(async () => {
    if (providerModelsRefreshing || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setIsLocalRefreshing(true);
    let limit: number | undefined;
    try {
      // force=true bypasses the 30-second TTL on refreshAuthStatus so an
      // explicit button press always fetches a fresh auth status, not just
      // models. Without force the auth part is silently dropped within 30 s of
      // the dialog open, leaving the provider filter on stale data.
      const refreshed = Promise.all([
        onHardRefreshProviderModels(),
        onRefreshAuthStatus(true),
        refreshVendorKeys(),
        refreshHarnessAvailability(),
      ]);
      await Promise.race([
        refreshed,
        new Promise<void>((resolve) => { limit = window.setTimeout(resolve, REFRESH_BUSY_LIMIT_MS); }),
      ]);
    } finally {
      window.clearTimeout(limit);
      refreshInFlightRef.current = false;
      setIsLocalRefreshing(false);
    }
  }, [providerModelsRefreshing, onHardRefreshProviderModels, onRefreshAuthStatus, refreshVendorKeys]);

  // agy supports model selection (CLI `--model`), so antigravity is a fully
  // selectable provider like the others: the chosen catalog model is stored in
  // `antigravity-model` and sent to the backend. We additionally surface agy's
  // currently-active model (from the active-model hook) as an informational
  // banner. The backend serves the live agy catalog with a fallback.
  const isAntigravity = provider === "antigravity";
  const {
    label: antigravityActiveLabel,
    loading: antigravityActiveLoading,
    error: antigravityActiveError,
  } = useAntigravityActiveModel(isAntigravity);

  // Compute per-provider visibility and disabled state via shared filter helpers.
  // Logic lives in providerAuthFilter.ts — no inline duplication here.
  const owner = useOptionalAuth()?.user?.role === "owner";
  const { t: settingsText } = useTranslation("settings");
  const { snapshot: harnessAvailability, save, saving } = useHarnessAvailability(owner && dialogOpen);

  function defaultControl(group: ProviderGroup) {
    const { enabled, source, error } = harnessAvailability;
    const id = enabled.find((item) => item === group.id);
    if (!owner || !id || source !== "live" || error) return null;
    const current = id === harnessAvailability.default;
    const label = t(current ? "providerSelection.defaultLabel" : "providerSelection.setDefaultLabel", { name: group.name });
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-pressed={current}
        aria-disabled={current || saving}
        aria-busy={saving}
        className="col-start-2 row-start-1 z-10 flex min-h-7 items-center gap-1 rounded-sm px-2 text-xs font-medium text-primary hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:text-muted-foreground aria-disabled:cursor-default aria-busy:opacity-60"
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
        onClick={async () => {
          if (current || saving) return;
          setFailure(null);
          setFailure(await save({ disabled: disabledOf(enabled), defaultHarness: id }));
        }}
      >
        {current && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
        {t(current ? "providerSelection.defaultHarness" : "providerSelection.setDefault")}
      </button>
    );
  }
  const offeredMeta = useMemo(() => pickerProviderMeta(harnessAvailability.enabled), [harnessAvailability.enabled]);

  const providerVisibilityMap = useMemo<Record<LLMProvider, boolean>>(() => {
    const result = {} as Record<LLMProvider, boolean>;
    for (const p of offeredMeta) {
      const status = providerAuthStatus[p.id];
      result[p.id] = status ? isProviderVisible(status) : false;
    }
    return result;
  }, [offeredMeta, providerAuthStatus]);

  const providerDisabledMap = useMemo<Record<LLMProvider, boolean>>(() => {
    const result = {} as Record<LLMProvider, boolean>;
    for (const p of PROVIDER_META) {
      const status = providerAuthStatus[p.id];
      result[p.id] = status ? isProviderDisabled(status) : true;
    }
    return result;
  }, [providerAuthStatus]);

  const visibleProviderGroups = useMemo<ProviderGroup[]>(() => {
    return offeredMeta
      .filter((p) => providerVisibilityMap[p.id])
      .map((p) => {
        const models = offeredModelCatalog[p.id]?.OPTIONS ?? [];
        return {
          id: p.id,
          name: p.name,
          // Hide models for disabled (not-authenticated) providers so the group
          // appears but no models are selectable. After catalog load, also hide
          // groups that have 0 models (empty catalog + no loading).
          models: providerDisabledMap[p.id] ? [] : models,
        };
      })
      // ADR-200 S9: an unlinked vendor body is not offered at all in the unified mode.
      .filter((g) => !(hideUnlinked && isVendorProvider(g.id) && !vendorKeyStatuses[g.id]))
      // Post-load: drop groups with 0 models when catalog has finished loading
      // and the group is not just disabled-awaiting-auth.
      .filter((g) => {
        if (providerDisabledMap[g.id]) return true; // keep disabled groups for CTA
        if (providerModelsLoading) return true; // fail-open during load
        return g.models.length > 0;
      });
  }, [offeredMeta, offeredModelCatalog, providerVisibilityMap, providerDisabledMap, providerModelsLoading, hideUnlinked, vendorKeyStatuses]);

  // Flat list of all rows across all visible groups — used by resolveFavoriteRows
  // to handle stale favourites: a favourite key that is no longer in this flat
  // set is skipped in the UI but kept in storage (may return if provider does).
  // وضع الاتصال لكل مزوّد — يُشتقّ من providerAuthStatus ويُمرَّر إلى
  // rowsForBody ليُلصَق على كل صفّ في المنتقي.
  const authModes = useMemo<Partial<Record<string, 'api_key' | 'subscription_oauth' | 'both' | null>>>(() => {
    const result: Partial<Record<string, 'api_key' | 'subscription_oauth' | 'both' | null>> = {};
    for (const p of PROVIDER_META) {
      const status = providerAuthStatus[p.id];
      if (status?.authMode) {
        result[p.id] = status.authMode;
      }
    }
    return result;
  }, [providerAuthStatus]);

  const accounts = useAccountsInUse();
  const allFlatRows = useMemo<PickerRow[]>(() => {
    return visibleProviderGroups.flatMap((group) =>
      rowsForBody(group.id, offeredModelCatalog, vendorKeyStatuses, authModes, { hideUnlinked, accounts }),
    );
  }, [visibleProviderGroups, offeredModelCatalog, vendorKeyStatuses, authModes, hideUnlinked, accounts]);

  /**
   * B-2133: the lists whose rows show under a group and that did not load. The Claude group also
   * carries its engines' rows, each from a list of its own; one without a key has no rows to doubt.
   */
  const listsOf = useCallback((group: ProviderGroup): { id: LLMProvider; name: string }[] => {
    if (providerDisabledMap[group.id] || (isVendorProvider(group.id) && !vendorKeyStatuses[group.id])) return [];
    const engines = accountTraitsOf(group.id)?.followsEngine ? ELIGIBLE_ENGINE_PROVIDERS.filter((engine) => vendorKeyStatuses[engine]) : [];
    return [{ id: group.id, name: group.name }, ...engines.map((id) => ({ id, name: engineProviderLabel(id) }))];
  }, [providerDisabledMap, vendorKeyStatuses]);
  const failedNames = visibleProviderGroups
    .flatMap(listsOf)
    .filter(({ id }) => providerModelStatus[id] === "failed")
    .map(({ name }) => isolateBidi(name));

  // Rows to show in the pinned favourites group. Empty while favourites load.
  const favoriteRows = useMemo<PickerRow[]>(
    () => (favoritesLoading ? [] : resolveFavoriteRows(allFlatRows, favorites)),
    [allFlatRows, favorites, favoritesLoading],
  );

  // Resolve the read-only label shown for antigravity: live agy value, a clear
  // loading placeholder, or an "unknown" fallback when agy reports nothing.
  const antigravityModelDisplay = useMemo(() => {
    if (antigravityActiveLoading) {
      return t("providerSelection.antigravity.loading", { defaultValue: "Loading…" });
    }
    if (antigravityActiveError || !antigravityActiveLabel) {
      return t("providerSelection.antigravity.unknown", { defaultValue: "Unknown" });
    }
    return antigravityActiveLabel;
  }, [antigravityActiveLoading, antigravityActiveError, antigravityActiveLabel, t]);


  // T-1953: keyed by FallbackCatalogProvider, not the wider LLMProvider — a
  // removed harness (ADR-229) has no picker model state left to index; `kimi` here
  // is the Claude ENGINE model slot (ADR-229), not a body.
  // A historical session displaying one of them falls back to `claudeModel`
  // below, same as `getCurrentModel`'s default for any id absent from the map.
  const modelByProvider = useMemo<Record<FallbackCatalogProvider, string>>(
    () => ({
      claude: claudeModel,
      codex: codexModel,
      antigravity: antigravityModel,
      opencode: opencodeModel,
      kimi: kimiModel,
      deepseek: deepseekModel,
      glm: glmModel,
      // sakana has no dedicated state/prop in this component yet; seed with
      // the placeholder default so Record<FallbackCatalogProvider, string> is exhaustive.
      sakana: PLACEHOLDER_FALLBACK_MODELS.DEFAULT,
      dsh: dshModel,
    }),
    [
      claudeModel,
      codexModel,
      antigravityModel,
      opencodeModel,
      kimiModel,
      deepseekModel,
      glmModel,
      dshModel,
    ],
  );

  const currentModel = getCurrentModel(provider, modelByProvider) ?? claudeModel;

  const currentModelLabel = useMemo(() => {
    // In engine-on-vendor mode the active model id is a vendor model, so resolve
    // its label against the vendor catalog rather than the Claude one.
    const lookupProvider =
      provider === "claude" && engineProvider ? engineProvider : provider;
    // Claude runs a local model on its local engine; Codex and dsh by the local id alone.
    const localLabel = (body: LocalBody) => localModelLabel(localOverlays[body] ?? [], currentModel)
      ?? currentModel.slice(currentModel.indexOf("/") + 1);
    if (lookupProvider === LOCAL_ENGINE) return localLabel("claude");
    if (isLocalBody(lookupProvider) && isLocalModelId(currentModel)) return localLabel(lookupProvider);
    const config = getModelConfig(lookupProvider, providerModelCatalog);
    const found = config.OPTIONS.find(
      (o: { value: string; label: string }) => o.value === currentModel,
    );
    return found?.label || currentModel;
  }, [provider, engineProvider, currentModel, providerModelCatalog, localOverlays]);

  const setModelForProvider = useCallback(
    (providerId: LLMProvider, modelValue: string) => {
      if (providerId === "claude") {
        setClaudeModel(modelValue);
        localStorage.setItem("claude-model", modelValue);
      } else if (providerId === "codex") {
        setCodexModel(modelValue);
        localStorage.setItem("codex-model", modelValue);
      } else if (providerId === "antigravity") {
        setAntigravityModel(modelValue);
        localStorage.setItem("antigravity-model", modelValue);
      } else if (providerId === "opencode") {
        setOpenCodeModel(modelValue);
        localStorage.setItem("opencode-model", modelValue);
      } else if (providerId === "kimi") {
        setKimiModel(modelValue);
        localStorage.setItem("kimi-model", modelValue);
      } else if (providerId === "deepseek") {
        setDeepSeekModel(modelValue);
        localStorage.setItem("deepseek-model", modelValue);
      } else if (providerId === "glm") {
        setGlmModel(modelValue);
        localStorage.setItem("glm-model", modelValue);
      } else if (providerId === "dsh") {
        setDshModel?.(modelValue);
        localStorage.setItem("dsh-model", modelValue);
      }
      // `kimi` above is the Claude engine slot. A removed harness (ADR-229)
      // is never reachable here: the picker no longer offers it, so `providerId` never names one on a
      // live selection. No fallback branch — silently writing to a deleted
      // provider's storage key would be as wrong as picking one at random.
    },
    [
      setClaudeModel,
      setCodexModel,
      setAntigravityModel,
      setOpenCodeModel,
      setKimiModel,
      setDeepSeekModel,
      setGlmModel,
      setDshModel,
    ],
  );

  const handleModelSelect = useCallback(
    (providerId: LLMProvider, modelValue: string) => {
      setProvider(providerId);
      // Picking any plain model leaves engine-on-vendor mode. (Switching to a
      // non-Claude provider also clears it in the hook, but a plain *Claude*
      // model keeps provider==='claude', so clear it explicitly here.)
      setEngineProvider(null);
      setModelForProvider(providerId, modelValue);
      setDialogOpen(false);
      setTimeout(() => textareaRef.current?.focus(), 100);
    },
    [setProvider, setEngineProvider, setModelForProvider, textareaRef],
  );

  const handleEngineSelect = useCallback(
    (vendorId: NonNullable<EngineProvider>, modelValue: string) => {
      onSelectClaudeEngineProvider(vendorId, modelValue);
      setDialogOpen(false);
      setTimeout(() => textareaRef.current?.focus(), 100);
    },
    [onSelectClaudeEngineProvider, textareaRef],
  );

  // True only while the Claude engine is actively pointed at a vendor endpoint.
  const isEngineActive = provider === "claude" && engineProvider != null;

  // Component-level selection check — used by the favourites group which
  // renders rows from multiple bodies and has no single `group.id` in scope.
  // Derives the body from `row.key` (format: `${body}:...`).
  const isRowSelectedGlobal = useCallback(
    (row: PickerRow): boolean => {
      if (row.engineProvider && isEngineProviderEligible(row.engineProvider)) {
        return (
          isEngineActive &&
          engineProvider === row.engineProvider &&
          claudeModel === row.model
        );
      }
      const rowBody = row.key.split(":")[0] as FallbackCatalogProvider;
      return (
        provider === rowBody &&
        modelByProvider[rowBody] === row.model &&
        !(rowBody === "claude" && isEngineActive)
      );
    },
    [isEngineActive, engineProvider, claudeModel, provider, modelByProvider],
  );
  // One label source for the engine axis (ADR-073 §6): the same name in the
  // group heading, the active-selection card and the "ready" line, so what the
  // user reads is always the engine that will actually be called.
  // A local engine is named by its server (ADR-227), never by the raw engine id.
  const engineProviderName = engineProvider === LOCAL_ENGINE
    ? (localOverlay === null
        ? t("localModels.engineShort", { defaultValue: "Local" })
        : localServerText(t, localServerForModel(localOverlay, claudeModel) ?? { kind: "deleted" }))
    : engineProvider ? engineProviderLabel(engineProvider) : null;
  const isLocalRowSelected = useCallback(
    (row: LocalPickerRow) => (row.body === "claude"
      ? isEngineActive && engineProvider === LOCAL_ENGINE && claudeModel === row.model
      : provider === row.body && modelByProvider[row.body] === row.model),
    [isEngineActive, engineProvider, claudeModel, provider, modelByProvider],
  );
  // Claude runs a local model on its local engine; Codex and dsh by the local model id alone.
  const handleLocalSelect = useCallback(
    (row: LocalPickerRow) => (row.body === "claude"
      ? handleEngineSelect(LOCAL_ENGINE, row.model)
      : handleModelSelect(row.body, row.model)),
    [handleModelSelect, handleEngineSelect],
  );

  // B-266: cmdk's <CommandEmpty> counts the items it has RENDERED, and a
  // collapsed group renders none. With START_COLLAPSED as the default (B-245)
  // the picker therefore announced "No models found" while sitting on top of
  // six groups full of models — a false statement produced by folding, not by
  // absence.
  //
  // The fix keeps cmdk's own emptiness for the ONE case where it is truthful —
  // an active search, during which every group is force-expanded
  // (`expanded = isSearching || …`), so zero rendered items really does mean
  // zero matches — and derives the no-search case from the DATA instead of
  // from the DOM. `hasPickableContent` asks "does the picker have anything at
  // all to offer?", which no collapse state can change.
  const hasPickableContent = favoriteRows.length > 0 || visibleProviderGroups.length > 0;
  // While the catalog is still loading an empty list means "not yet", not
  // "none" — stay silent rather than assert either way.
  const showTrulyEmpty = !isSearching && !hasPickableContent && !providerModelsLoading;

  if (!selectedSession && !currentSessionId) {
    return (
      <div className="flex h-full items-center justify-center px-4">
        <div className="w-full max-w-md">
          <div className="mb-8 text-center">
            <h2 className="text-lg font-semibold text-foreground sm:text-xl">
              {t("providerSelection.title")}
            </h2>
            <p className="mt-1 text-[13px] text-muted-foreground">
              {t("providerSelection.description")}
            </p>
          </div>

          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogTrigger asChild>
              <Card
                className="group mx-auto max-w-xs cursor-pointer border-border/60 transition-all duration-150 hover:border-border hover:shadow-md active:scale-[0.99]"
                role="button"
                tabIndex={0}
              >
                <div className="flex items-center gap-2 p-3">
                  <SessionProviderLogo
                    provider={provider}
                    className="h-5 w-5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="text-xs font-semibold text-foreground">
                        {isEngineActive
                          ? t("providerSelection.engineOnVendor", {
                              provider: engineProviderName,
                              defaultValue: "Claude agent on {{provider}}",
                            })
                          : getProviderDisplayName(provider)}
                      </span>
                      <span className="text-xs text-muted-foreground">·</span>
                      <span className="truncate text-xs text-foreground">
                        {/* Show the selected catalog model for every provider,
                            including agy (now fully selectable). */}
                        {currentModelLabel}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {t("providerSelection.clickToChange", {
                        defaultValue: "Click to change model",
                      })}
                    </p>
                    {isAntigravity && (
                      <p
                        className="mt-0.5 truncate text-[11px] text-muted-foreground/70"
                        aria-live="polite"
                      >
                        {t("providerSelection.antigravity.activeModel", {
                          defaultValue: "agy active model: {{model}}",
                          model: antigravityModelDisplay,
                        })}
                      </p>
                    )}
                  </div>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-y-0.5" />
                </div>
              </Card>
            </DialogTrigger>

            <DialogContent className="max-w-md overflow-hidden p-0">
              <DialogTitle>{t('providerSelection.modelSelectorTitle', { defaultValue: 'Model Selector' })}</DialogTitle>
              <div className="flex items-center justify-between border-b border-border/60 bg-muted/20 px-4 py-3">
                <p className="text-sm font-semibold text-foreground">{t('providerSelection.chooseModel', { defaultValue: 'Choose a model' })}</p>
                <button
                  type="button"
                  onClick={handleRefreshClick}
                  disabled={providerModelsRefreshing || isLocalRefreshing}
                  aria-label={
                    (providerModelsRefreshing || isLocalRefreshing)
                      ? t("providerSelection.refresh.refreshing", { defaultValue: "Refreshing…" })
                      : t("providerSelection.refresh.button", { defaultValue: "Refresh models and auth status" })
                  }
                  title={
                    (providerModelsRefreshing || isLocalRefreshing)
                      ? t("providerSelection.refresh.refreshing", { defaultValue: "Refreshing…" })
                      : t("providerSelection.refresh.button", { defaultValue: "Refresh models and auth status" })
                  }
                  className="flex h-7 w-7 items-center justify-center rounded border border-border/50 bg-background/80 text-muted-foreground shadow-sm backdrop-blur transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                >
                  <RefreshCw
                    className={["h-3.5 w-3.5", (providerModelsRefreshing || isLocalRefreshing) ? "animate-spin" : ""].join(" ").trim()}
                    aria-hidden="true"
                  />
                </button>
              </div>
              {owner && (failure || harnessAvailability.error) && (
                <p role="alert" className="px-3 py-2 text-sm text-destructive">
                  {settingsText(failure ? harnessSaveFailureKey(failure) : "harnessAvailability.errors.readFailed")}
                </p>
              )}
              {/* One announcement for all the lists; each group shows its own notice. */}
              <p role="status" className="sr-only">
                {failedNames.length > 0 && t("modelList.failedAnnounce", {
                  names: failedNames.join(t("modelList.separator", { defaultValue: ", " })),
                })}
              </p>
              <Command>
                <CommandInput
                  placeholder={t("providerSelection.searchModels", {
                    defaultValue: "Search models...",
                  })}
                  onValueChange={setSearchQuery}
                />
                <CommandList className="max-h-[350px]">
                  {/* B-266: mounted only while a search is filtering. Outside
                      search, collapsed groups render no items and cmdk would
                      call the list empty although it is not. */}
                  {isSearching && (
                    <CommandEmpty>
                      {t("providerSelection.noModelsFound", {
                        defaultValue: "No models found.",
                      })}
                    </CommandEmpty>
                  )}
                  {showTrulyEmpty && (
                    <div
                      role="status"
                      data-testid="picker-empty"
                      className="py-6 text-center text-sm text-muted-foreground"
                    >
                      {t("providerSelection.noModelsFound", {
                        defaultValue: "No models found.",
                      })}
                    </div>
                  )}

                  {/* ── Favourites group ── pinned at top, expanded by default.
                      Hidden during search to avoid confusing duplicates: the same
                      model appears in its body group when all groups expand on
                      search, so the favourites copy would show twice. Hiding it
                      keeps search results clean without losing the model from
                      results (it still appears in its body group). */}
                  {!isSearching && favoriteRows.length > 0 && (() => {
                    // The favourites group defaults to EXPANDED (opposite of the
                    // START_COLLAPSED default that applies to body groups — the
                    // whole point of a pinned favourites section is immediate
                    // visibility). A stored user preference still wins.
                    const FAV_GROUP_ID = "__favorites__";
                    const favStoredCollapsed = collapsedMap[FAV_GROUP_ID];
                    const favExpandedNoSearch = favStoredCollapsed !== undefined
                      ? !favStoredCollapsed
                      : true; // default open
                    return (
                      <CommandGroup
                        key={FAV_GROUP_ID}
                        className="[&_[cmdk-group-heading]]:uppercase"
                      >
                        <CollapsibleGroupHeader
                          expanded={favExpandedNoSearch}
                          onToggle={() => toggleGroup(FAV_GROUP_ID, favExpandedNoSearch)}
                        >
                          <Star className="h-3.5 w-3.5 shrink-0 fill-current text-amber-400" aria-hidden="true" />
                          <span className="truncate">
                            {t("providerSelection.favorites.group", { defaultValue: "Favourites" })}
                          </span>
                        </CollapsibleGroupHeader>
                        {favExpandedNoSearch && favoriteRows.map((row) => {
                          const engineText = t(
                            `providerSelection.engineLine.${row.engine.key}`,
                            {
                              ...row.engine.vars,
                              defaultValue: ENGINE_LINE_FALLBACK[row.engine.key] ?? "via {{engine}}",
                            },
                          );
                          const isFav = isFavorite(row.key, favorites);
                          return (
                            <CommandItem
                              key={`fav:${row.key}`}
                              value={`fav ${row.label} ${row.description || ''} ${engineText}`}
                              onSelect={() => {
                                if (row.engineProvider && isEngineProviderEligible(row.engineProvider)) {
                                  handleEngineSelect(row.engineProvider, row.model);
                                  return;
                                }
                                // Determine which body this row belongs to by its key prefix.
                                const bodyId = row.key.split(':')[0] as typeof visibleProviderGroups[number]['id'];
                                handleModelSelect(bodyId, row.model);
                              }}
                              className="ms-4 border-s border-border/40 ps-4 group"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <div className="truncate">{row.label}</div>
                                  {row.authMode === 'api_key' && (
                                    <span className="shrink-0 rounded bg-muted/60 px-1 py-0.5 text-[9px] font-medium text-muted-foreground" title={t("providerSelection.authMode.apiKey", { defaultValue: "API key" })}>
                                      API
                                    </span>
                                  )}
                                  {row.authMode === 'both' && (
                                    <span className="shrink-0 rounded bg-muted/60 px-1 py-0.5 text-[9px] font-medium text-muted-foreground" title={t("providerSelection.authMode.both", { defaultValue: "Subscription + API" })}>
                                      +API
                                    </span>
                                  )}
                                </div>
                                <div className="truncate text-xs text-muted-foreground">{engineText}</div>
                                {row.description && (
                                  <div className="truncate text-[11px] text-muted-foreground/70">
                                    {row.description}
                                  </div>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {/* Star: always filled in the favourites group; toggles on click.
                                    stopPropagation prevents cmdk from treating the star click as
                                    a model selection (pointerdown + click both intercepted). */}
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleToggleFavorite(row.key);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
                                      e.stopPropagation();
                                      e.preventDefault();
                                      handleToggleFavorite(row.key);
                                    }
                                  }}
                                  aria-label={
                                    isFav
                                      ? t("providerSelection.favorites.removeAriaLabel", {
                                          model: row.label,
                                          defaultValue: "Remove {{model}} from favourites",
                                        })
                                      : t("providerSelection.favorites.addAriaLabel", {
                                          model: row.label,
                                          defaultValue: "Add {{model}} to favourites",
                                        })
                                  }
                                  aria-pressed={isFav}
                                  className="rounded p-0.5 text-amber-400 transition-colors hover:text-amber-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  <Star
                                    className="h-3.5 w-3.5 fill-current"
                                    aria-hidden="true"
                                  />
                                </button>
                                {isRowSelectedGlobal(row) && (
                                  <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                                )}
                              </div>
                            </CommandItem>
                          );
                        })}
                      </CommandGroup>
                    );
                  })()}

                  {visibleProviderGroups.map((group, idx) => {
                    const isProviderDisabled = providerDisabledMap[group.id];
                    // ADR-030: a vendor provider with no configured API key is
                    // shown but locked, with a CTA to add a key instead of models.
                    const isLockedVendor =
                      isVendorProvider(group.id) && !vendorKeyStatuses[group.id];
                    // B-245: one row per runnable combination. For the Claude body
                    // this already includes its engine rows, so there is no longer a
                    // second pass of "Claude engine on X" groups after every body —
                    // the axis lives inside the body it belongs to.
                    // agy accepts `--model` (measured on 1.1.9), so its rows are
                    // listed in full like every other body. This used to be
                    // `allRows.slice(0, 1)`, which clamped the group to the single
                    // "agy default" row and hid the whole live `agy models`
                    // catalog even though the backend was already serving it.
                    const rows: PickerRow[] = rowsForBody(
                      group.id,
                      offeredModelCatalog,
                      vendorKeyStatuses,
                      authModes,
                      { hideUnlinked, accounts, foldFor: modelByProvider[group.id as FallbackCatalogProvider] },
                    );
                    // T-871: only a group that actually lists rows is collapsible
                    // (disabled/locked/loading groups show a CTA — nothing to fold).
                    const isCollapsible =
                      !isProviderDisabled && !isLockedVendor && rows.length > 0;
                    const expandedNoSearch = resolveExpandedNoSearch({
                      storedCollapsed: collapsedMap[group.id],
                    });
                    const expanded = isSearching || expandedNoSearch;
                    const groupStatus = providerModelStatus[group.id];
                    const isListLoading = groupStatus ? groupStatus === "loading" : rows.length === 0 && providerModelsLoading;

                    /** True when this row is the run the composer will actually make. */
                    const isRowSelected = (row: PickerRow): boolean => (
                      row.engineProvider
                        ? isEngineActive && engineProvider === row.engineProvider && claudeModel === row.model
                        : provider === group.id
                          && currentModel === row.model
                          && !(group.id === "claude" && isEngineActive)
                    );

                    return (
                      <Fragment key={group.id}>
                      <CommandGroup
                        className={
                          idx > 0
                            ? "border-t border-border/40 [&_[cmdk-group-heading]]:mt-1 [&_[cmdk-group-heading]]:uppercase"
                            : "[&_[cmdk-group-heading]]:uppercase"
                        }
                        heading={
                          isCollapsible ? undefined : (
                            <span className="flex items-center gap-1.5">
                              <SessionProviderLogo provider={group.id} className={["h-3.5 w-3.5 shrink-0", isProviderDisabled ? "opacity-50" : ""].join(" ").trim()} />
                              <span className={isProviderDisabled ? "opacity-50" : ""}>{group.name}</span>
                            </span>
                          )
                        }
                      >
                        {isCollapsible && (
                          <CollapsibleGroupHeader
                            expanded={expanded}
                            onToggle={() => toggleGroup(group.id, expandedNoSearch)}
                            action={defaultControl(group)}
                          >
                            <SessionProviderLogo provider={group.id} className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{group.name}</span>
                          </CollapsibleGroupHeader>
                        )}
                        {listsOf(group).map((list) => (
                          <ModelListNotice
                            key={list.id}
                            provider={list.id}
                            name={list.name}
                            status={providerModelStatus[list.id]}
                            offered={offeredModelCatalog[list.id]}
                            onRetry={() => onRetryProviderModels(list.id)}
                            isLive={false}
                            className="px-2 pb-2 pt-1"
                          />
                        ))}
                        {isProviderDisabled ? (
                          // Provider is installed but not authenticated — show CTA only.
                          <div className="ms-4 border-s border-border/40 py-2 ps-4">
                            <p className="mb-1.5 text-[11px] text-muted-foreground">
                              {t("providerSelection.providerUnavailable", { defaultValue: "Coding agent not available" })}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                setDialogOpen(false);
                                openSettings('agents');
                              }}
                              className="inline-flex items-center gap-1 rounded border border-border/60 bg-muted/40 px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={t("providerSelection.signIn", { defaultValue: "Sign in" })}
                            >
                              <Settings className="h-3 w-3" aria-hidden="true" />
                              {t("providerSelection.signIn", { defaultValue: "Sign in" })}
                            </button>
                          </div>
                        ) : (
                          <>
                            {isLockedVendor ? (
                              <CommandItem
                                value={`${group.name} add api key`}
                                onSelect={() => {
                                  setDialogOpen(false);
                                  // T-1205 — الاعتماد عاد إلى تبويب «الحساب»، وهذه
                                  // المرّة **بالنموذج نفسه** لا بفقرة إشارة: بطاقة
                                  // الشركة تُعرض في صفحة كل وكيلٍ يقرأ مفتاحها.
                                  // وB-413 — والوجهة **منزلُ الشركة** لا اسمُ
                                  // المجموعة: مجموعةٌ مقفولة لشركةٍ بلا بلاطة ظاهرة
                                  // تقود إلى تبويب المورّدين حيث بطاقتُها فعلاً.
                                  onShowSettings?.(
                                    credentialDeepLink(bodyCredentialDestination(group.id), group.id),
                                  );
                                }}
                                className="ms-4 border-s border-border/40 ps-4"
                              >
                                <KeyRound className="me-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                                  {t("providerSelection.addApiKey", {
                                    provider: group.name,
                                    defaultValue: "Add {{provider}} API key to enable",
                                  })}
                                </span>
                              </CommandItem>
                            ) : null}
                            {((isCollapsible && !expanded) ? [] : (isLockedVendor ? [] : rows)).map((row) => {
                              // The engine sentence is part of the searchable text:
                              // typing "z.ai" or "zen" finds the runs on them.
                              const engineText = t(`providerSelection.engineLine.${row.engine.key}`, {
                                ...row.engine.vars,
                                defaultValue: ENGINE_LINE_FALLBACK[row.engine.key] ?? "via {{engine}}",
                              });
                              return (
                                <CommandItem
                                  key={row.key}
                                  keywords={row.levelKeywords}
                                  value={`${group.name} ${row.label} ${row.description || ''} ${engineText}`}
                                  onSelect={() => {
                                    if (row.locked) {
                                      setDialogOpen(false);
                                      // ‏B-413 — كان هنا «‏the only surface that writes one
                                      // is this agent's Account tab (T-1205)»، وT-1206
                                      // أبطلته في الساعات نفسها: حساب الوكيل يحمل بطاقة
                                      // شركته الأصيلة وحدها، ومفتاح المحرّك ملكُ شركةٍ
                                      // أخرى بطاقتُها في صفحة وكيلٍ آخر (أو في تبويب
                                      // المورّدين). الوجهة محسوبةٌ على الصفّ من
                                      // `companyHomeAgent`، فلا يقول الزرُّ مكاناً غير
                                      // الذي تُصيَّر البطاقة فيه.
                                      onShowSettings?.(
                                        credentialDeepLink(row.credentialDestination, group.id),
                                      );
                                      return;
                                    }
                                    if (row.engineProvider && isEngineProviderEligible(row.engineProvider)) {
                                      handleEngineSelect(row.engineProvider, row.model);
                                      return;
                                    }
                                    handleModelSelect(group.id, row.model);
                                  }}
                                  className="ms-4 border-s border-border/40 ps-4 group"
                                >
                                  {row.locked && (
                                    <KeyRound className="me-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                      <div className={["truncate", row.locked ? "text-muted-foreground" : ""].join(" ").trim()}>
                                        {row.label}
                                      </div>
                                      {row.authMode === 'api_key' && (
                                        <span className="shrink-0 rounded bg-muted/60 px-1 py-0.5 text-[9px] font-medium text-muted-foreground" title={t("providerSelection.authMode.apiKey", { defaultValue: "API key" })}>
                                          API
                                        </span>
                                      )}
                                      {row.authMode === 'both' && (
                                        <span className="shrink-0 rounded bg-muted/60 px-1 py-0.5 text-[9px] font-medium text-muted-foreground" title={t("providerSelection.authMode.both", { defaultValue: "Subscription + API" })}>
                                          +API
                                        </span>
                                      )}
                                    </div>
                                    <div className="truncate text-xs text-muted-foreground">{engineText}</div>
                                    {row.description && (
                                      <div className="truncate text-[11px] text-muted-foreground/70">
                                        {row.description}
                                      </div>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {/* Star button — invisible on non-favourite rows until hover/focus.
                                        stopPropagation on pointerdown + click prevents cmdk from
                                        treating a star click as a model-select action. Not shown on
                                        locked rows (they open settings, not a model run). */}
                                    {!row.locked && (() => {
                                      const isFav = isFavorite(row.key, favorites);
                                      return (
                                        <button
                                          type="button"
                                          onPointerDown={(e) => e.stopPropagation()}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleToggleFavorite(row.key);
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
                                              e.stopPropagation();
                                              e.preventDefault();
                                              handleToggleFavorite(row.key);
                                            }
                                          }}
                                          aria-label={
                                            isFav
                                              ? t("providerSelection.favorites.removeAriaLabel", {
                                                  model: row.label,
                                                  defaultValue: "Remove {{model}} from favourites",
                                                })
                                              : t("providerSelection.favorites.addAriaLabel", {
                                                  model: row.label,
                                                  defaultValue: "Add {{model}} to favourites",
                                                })
                                          }
                                          aria-pressed={isFav}
                                          className={[
                                            "rounded p-0.5 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                            isFav
                                              ? "text-amber-400 hover:text-amber-500"
                                              : "text-muted-foreground/40 opacity-0 hover:text-amber-400 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
                                          ].join(" ").trim()}
                                        >
                                          <Star
                                            className={["h-3.5 w-3.5", isFav ? "fill-current" : ""].join(" ").trim()}
                                            aria-hidden="true"
                                          />
                                        </button>
                                      );
                                    })()}
                                    {isRowSelected(row) && (
                                      <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                                    )}
                                  </div>
                                </CommandItem>
                              );
                            })}
                            {!isLockedVendor && isListLoading && (rows.length === 0 || expanded) ? (
                              <CommandItem disabled className="ms-4 border-s border-border/40 ps-4 text-muted-foreground">
                                {t("providerSelection.loadingModels", { defaultValue: "Loading models…" })}
                              </CommandItem>
                            ) : null}
                          </>
                        )}
                      </CommandGroup>
                      {isLocalBody(group.id) && localBlocks[group.id].length > 0 && (
                        <LocalModelPickerBlocks
                          blocks={localBlocks[group.id]}
                          isSelected={isLocalRowSelected}
                          onSelect={handleLocalSelect}
                          onOpenServerSettings={() => {
                            setDialogOpen(false);
                            onShowSettings?.({ tab: "agents", localModels: true });
                          }}
                        />
                      )}
                      </Fragment>
                    );
                  })}
                </CommandList>
              </Command>
            </DialogContent>
          </Dialog>

          <p className="mt-4 text-center text-sm text-muted-foreground/70">
            {isEngineActive
              ? t("providerSelection.readyPrompt.claudeEngine", {
                  provider: engineProviderName,
                  model: currentModelLabel,
                  defaultValue:
                    "Ready: the Claude coding agent runs on {{provider}} with {{model}}. Start typing your message below.",
                })
              : {
                claude: t("providerSelection.readyPrompt.claude", {
                  model: claudeModel,
                }),
                codex: t("providerSelection.readyPrompt.codex", {
                  model: isLocalModelId(codexModel) ? currentModelLabel : codexModel,
                }),
                antigravity: t("providerSelection.readyPrompt.antigravity", {
                  model: antigravityModel,
                  defaultValue: "Ready with Antigravity (agy) {{model}}",
                }),
                opencode: t("providerSelection.readyPrompt.opencode", {
                  model: opencodeModel,
                  defaultValue: "Ready with OpenCode {{model}}",
                }),
                deepseek: t("providerSelection.readyPrompt.deepseek", {
                  model: deepseekModel,
                  defaultValue: "Ready to use DeepSeek with {{model}}. Start typing your message below.",
                }),
                glm: t("providerSelection.readyPrompt.glm", {
                  model: glmModel,
                  defaultValue: "Ready to use GLM with {{model}}. Start typing your message below.",
                }),
                sakana: t("providerSelection.readyPrompt.sakana", {
                  defaultValue: "Ready with Sakana",
                }),
                dsh: t("providerSelection.readyPrompt.dsh", {
                  model: isLocalModelId(dshModel) ? currentModelLabel : dshModel,
                  defaultValue: "Ready to use DeepSeek Harness with {{model}}. Start typing your message below.",
                }),
                // A removed harness (ADR-229)
                // has no entry: the picker never selects one, and an empty
                // historical session falls back to the Claude prompt below.
              }[provider as ActiveBodyProvider] ?? t("providerSelection.readyPrompt.claude", {
                model: claudeModel,
              })
            }
          </p>

          {provider === "dsh" && !isEngineActive && <DshSelectionDisclosure local={isLocalModelId(dshModel)} />}

          <p className="mt-3 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground/60">
            <Trans
              t={t}
              ns="chat"
              i18nKey="providerSelection.pressToSearch"
              values={{ shortcut: MOD_KEY === "⌘" ? "⌘K" : "Ctrl+K" }}
              components={{
                kbd: (
                  <kbd className="inline-flex items-center gap-0.5 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px]" />
                ),
              }}
            />
          </p>
        </div>
      </div>
    );
  }

  if (selectedSession) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="max-w-md px-6 text-center">
          <p className="mb-1.5 text-lg font-semibold text-foreground">
            {t("session.continue.title")}
          </p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t("session.continue.description")}
          </p>
        </div>
      </div>
    );
  }

  return null;
}
