import { Copy, Info, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { usesCodexDeviceAuth } from '../../../../shared/harness-capabilities.contract';
import { DEFAULT_PROJECT_FOR_EMPTY_SHELL } from '../../../constants/config';
import { CODEX_DEVICE_AUTH_URL } from '../../shell/constants/constants';
import { CODEX_DEVICE_COMMAND } from '../../shell/utils/auth';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { Button, Dialog, DialogContent } from '../../../shared/view/ui';
import type { ActiveBodyProvider } from '../../../types/app';

import ProviderLoginTerminal from './ProviderLoginTerminal';

type ProviderLoginModalProps = {
  isOpen: boolean;
  onClose: () => void;
  provider?: ActiveBodyProvider;
  /** Extra Codex login: identify the same account on screen and in the terminal. */
  credential?: { id: string; label: string };
  onComplete?: (exitCode: number) => void;
  customCommand?: string;
  isAuthenticated?: boolean;
};

const getProviderCommand = ({
  provider,
  customCommand,
  isAuthenticated: _isAuthenticated,
}: {
  provider: ActiveBodyProvider;
  customCommand?: string;
  isAuthenticated: boolean;
}) => {
  if (customCommand) {
    return customCommand;
  }

  if (provider === 'claude') {
    // B-1260: FULL OAuth is the default link. `claude setup-token` mints an
    // INFERENCE-ONLY token (consent shows two lines; no usage/profile), so it
    // linked an account that never fully worked. `claude auth login` mints
    // access + refresh with full scopes and, when no localhost callback exists
    // (nassaj is remote), prints an authorize URL and a "Paste code here if
    // prompted >" prompt — verified in the bundled CLI 2.1.273 — so it completes
    // headless. The CLI writes .credentials.json itself; no token is pasted into
    // nassaj. Must match PROVIDER_LOGIN_COMMAND_ALLOWLIST in
    // shell-websocket.service.ts exactly. (setup-token stays as the API-panel
    // fallback there, not here.)
    return 'claude auth login';
  }

  if (provider === 'codex') {
    // nassaj always runs on a remote server — the standard localhost:1455 callback
    // flow can never complete. Use --device-auth unconditionally: it prints a
    // link + device code in the terminal; the user opens the link in their own
    // browser and enters the code without needing localhost.
    return CODEX_DEVICE_COMMAND;
  }

  if (provider === 'opencode') {
    return 'opencode auth login';
  }

  if (provider === 'antigravity') {
    return 'agy';
  }

  return `echo "No login command configured for ${provider}"`;
};

/**
 * English fallbacks for the per-agent modal title. Brand and CLI names stay
 * latin in every locale — only the surrounding wording is translated.
 */
const PROVIDER_TITLE_DEFAULTS: Partial<Record<ActiveBodyProvider, string>> = {
  claude: 'Claude CLI Login',
  codex: 'Codex CLI Login',
  opencode: 'OpenCode CLI Login',
  antigravity: 'Antigravity (agy) Configuration',
};

/** Latin command/identifier inside a translated sentence — never mirrored. */
const INLINE_CODE_CLASS =
  'rounded bg-amber-100 px-1 font-mono text-xs whitespace-nowrap dark:bg-amber-900/50';

/**
 * أمرٌ لاتيني داخل جملةٍ عربية. **`dir="ltr"` وحده لا يكفي**: خوارزمية الاتجاهين
 * تدمج المقطع في سياق الفقرة ما لم يُعزَل، فينزلق ما يليه من ترقيمٍ إلى الطرف
 * الخطأ — قِيس في هذه الإفادة نفسها: `sk-ant-oat01-` انكسر سطرين ووقعت نقطتُه
 * قبل بقيّته. `unicode-bidi: isolate` يقطع المقطع عن جواره، و`whitespace-nowrap`
 * يمنع كسرَ معرّفٍ يُنسخ حرفياً. (نفس علاج AccountContent، ADR بصري واحد.)
 */
function InlineCode({ children }: { children?: ReactNode }) {
  return (
    <code dir="ltr" style={{ unicodeBidi: 'isolate' }} className={INLINE_CODE_CLASS}>
      {children}
    </code>
  );
}

/**
 * Providers whose CLI login is a DEVICE-CODE flow. nassaj always runs on a
 * remote server, so any localhost-callback login is unusable; these CLIs print a
 * link + a short code the operator opens in their own browser. The banner is
 * rendered above the embedded terminal so the flow is explained before the codes
 * scroll past.
 *
 * `claude` belongs here. B-1260: the command is now `claude auth login` (FULL
 * OAuth), not `claude setup-token` (inference-only). auth login prints an
 * authorize URL and, when no localhost callback exists (nassaj is remote), a
 * "Paste code here if prompted >" prompt: the operator authorizes in their own
 * browser, copies the code, and pastes it straight BACK INTO THIS TERMINAL. The
 * CLI then writes the credential itself — there is no separate "copy the token
 * into a card" step anymore, so the notice names the in-terminal paste, not a
 * second field.
 *
 * An entry may override the banner heading; `title` defaults to
 * "Device Authorization", which is right for a device-code flow and wrong for
 * Claude's authorize-and-paste-back one.
 */
const DEVICE_AUTH_NOTICES: Partial<
  Record<ActiveBodyProvider, { title?: ReactNode; body: ReactNode[] }>
> = {
  claude: {
    title: (
      <Trans
        ns="settings"
        i18nKey="providerLogin.deviceAuth.claude.title"
        defaults="Two steps: authorize, then paste the code into the terminal"
      />
    ),
    body: [
      <Trans
        key="intro"
        ns="settings"
        i18nKey="providerLogin.deviceAuth.claude.intro"
        defaults="The terminal below runs <cmd>claude auth login</cmd>. It prints a sign-in link — open it in your own browser and authorize (no localhost required). This links your full Claude subscription, not an inference-only token."
        components={{ cmd: <InlineCode /> }}
      />,
      <Trans
        key="paste"
        ns="settings"
        i18nKey="providerLogin.deviceAuth.claude.paste"
        defaults="After you authorize, the browser shows a code. Copy it and paste it back <b>into this terminal</b> at the <cmd>Paste code here</cmd> prompt, then press Enter. nassaj stores nothing itself — the Claude CLI saves the credential. When it finishes, the account card behind this dialog shows the new state."
        components={{ b: <strong />, cmd: <InlineCode /> }}
      />,
    ],
  },
  codex: {
    body: [
      <Trans
        key="intro"
        ns="settings"
        i18nKey="providerLogin.deviceAuth.codex.intro"
        defaults="The terminal below will display a link and a device code. Open the link in your browser and enter the code to authorize Codex — no localhost required."
      />,
      <Trans
        key="retry"
        ns="settings"
        i18nKey="providerLogin.deviceAuth.codex.retry"
        defaults="Enable device code authorization for Codex in ChatGPT Security Settings, then run <cmd>codex login --device-auth</cmd> again."
        components={{ cmd: <InlineCode /> }}
      />,
    ],
  },
};

function DeviceInstructions({ paragraphs }: { paragraphs: ReactNode[] }) {
  const { t } = useTranslation('settings');
  const [feedback, setFeedback] = useState('');
  return (
    <details className="shrink-0 border-b border-border bg-muted px-3 text-sm text-foreground">
      <summary className="cursor-pointer py-3 font-medium focus-visible:ring-2 focus-visible:ring-ring">
        {t('providerLogin.deviceAuth.title', { defaultValue: 'Device Authorization' })}
      </summary>
      <div className="space-y-2 pb-2 leading-relaxed">
        {paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
        <div className="flex flex-wrap items-center gap-2">
          <bdi dir="ltr" className="select-text [overflow-wrap:anywhere]">{CODEX_DEVICE_AUTH_URL}</bdi>
          <Button type="button" variant="outline" className="min-h-11" onClick={async () => {
            const copied = await copyTextToClipboard(CODEX_DEVICE_AUTH_URL);
            setFeedback(copied ? t('providerLogin.action.copied') : t('terminals:copyFailed'));
          }}>
            <Copy aria-hidden="true" />
            {t('chat:inlineCode.copyLink')}
          </Button>
          <span role="status">{feedback}</span>
        </div>
      </div>
    </details>
  );
}

/** Codex runs without typing. Reserve the visible window for its prompt and copy controls. */
export default function ProviderLoginModal({
  isOpen,
  onClose,
  provider = 'claude',
  credential,
  onComplete,
  customCommand,
  isAuthenticated = false,
}: ProviderLoginModalProps) {
  const { t } = useTranslation('settings');

  if (!isOpen) {
    return null;
  }

  const command = getProviderCommand({ provider, customCommand, isAuthenticated });
  const deviceLogin = usesCodexDeviceAuth(provider) && command === CODEX_DEVICE_COMMAND;
  const titleDefault = PROVIDER_TITLE_DEFAULTS[provider];
  const title = titleDefault
    ? t(`providerLogin.title.${provider}`, { defaultValue: titleDefault })
    : t('providerLogin.title.generic', {
        provider,
        defaultValue: '{{provider}} CLI Configuration',
      });
  const deviceAuthNotice = credential && usesCodexDeviceAuth(provider)
    ? { title: undefined, body: [t('credentialGrants.named.deviceInstructions')] }
    : DEVICE_AUTH_NOTICES[provider];

  const handleComplete = (exitCode: number) => {
    onComplete?.(exitCode);
    // Keep the modal open so users can read terminal output before closing.
  };

  const content = (
    <>
        <div className={deviceLogin
          ? 'flex shrink-0 items-center justify-between border-b border-border px-3'
          : 'flex items-center justify-between border-b border-border p-4'}>
          <h3 id="provider-login-title" className="min-w-0 text-lg font-semibold text-foreground">
            {title}
            {credential && <bdi className="block text-sm font-medium [overflow-wrap:anywhere]">{credential.label}</bdi>}
          </h3>
          <button
            type="button" onClick={onClose}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t('providerLogin.close', { defaultValue: 'Close login modal' })}
          >
            <X className="h-6 w-6" />
          </button>
        </div>

        {deviceLogin && deviceAuthNotice && <DeviceInstructions paragraphs={deviceAuthNotice.body} />}
        <div className={deviceLogin ? 'min-h-40 flex-1' : 'flex-1 overflow-hidden'}>
          {deviceAuthNotice && !deviceLogin ? (
            <div className="flex h-full flex-col">
              <div className="flex-shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-800/50 dark:bg-amber-900/20">
                <div className="flex gap-3">
                  <Info className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-amber-900 dark:text-amber-100">
                      {deviceAuthNotice.title
                        ?? t('providerLogin.deviceAuth.title', { defaultValue: 'Device Authorization' })}
                    </p>
                    {deviceAuthNotice.body.map((paragraph, index) => (
                      <p
                        // Static, provider-keyed copy: the array never reorders.
                        key={index}
                        className="text-sm text-amber-800 dark:text-amber-200"
                      >
                        {paragraph}
                      </p>
                    ))}
                  </div>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">
                <ProviderLoginTerminal
                  project={DEFAULT_PROJECT_FOR_EMPTY_SHELL}
                  command={command}
                  provider={provider}
                  credentialId={credential?.id}
                  onComplete={handleComplete}
                  onClose={onClose}
                />
              </div>
            </div>
          ) : (
            <ProviderLoginTerminal
              key={credential?.id}
              credentialId={credential?.id}
              project={DEFAULT_PROJECT_FOR_EMPTY_SHELL}
              command={command}
              provider={provider}
              onComplete={handleComplete}
              onClose={onClose}
            />
          )}
        </div>
    </>
  );

  if (deviceLogin) {
    // AppContent publishes the keyboard-adjusted top and height. Keep the
    // dialog centred inside that region, including landscape and split view.
    const top = 'calc(var(--vv-top, 0px) + var(--shell-safe-top, 0px))';
    const height = `min(calc(var(--vv-height, 100dvh) - var(--shell-safe-top, 0px)), calc(100dvh - ${top}))`;
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent layerClassName="z-[10000]" aria-labelledby="provider-login-title"
          style={{ insetBlockStart: `calc(${top} + ${height} / 2)`, blockSize: height }}
          className="flex max-w-4xl flex-col overflow-y-auto rounded-none bg-card md:max-h-[max(36rem,75dvh)] md:rounded-lg">
          {content}
        </DialogContent>
      </Dialog>
    );
  }
  if (credential) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent layerClassName="z-[10000]" aria-labelledby="provider-login-title"
          className="flex h-dvh max-w-4xl flex-col overflow-y-auto rounded-none bg-card max-md:pb-12 md:h-3/4 md:rounded-lg">
          {content}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="provider-login-title" className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 max-md:items-stretch max-md:justify-stretch">
      <div className="flex h-3/4 w-full max-w-4xl flex-col rounded-lg bg-card shadow-xl max-md:m-0 max-md:h-full max-md:max-w-none max-md:rounded-none md:m-4 md:h-3/4 md:max-w-4xl md:rounded-lg">
        {content}
      </div>
    </div>
  );
}
