import { Check, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActiveBodyProvider } from '../../../types/app';
import { refreshHarnessAvailability } from '../../../stores/harnessAvailabilityStore';
import { authenticatedFetch } from '../../../utils/api';
import { useAuth } from '../../auth';
import { harnessSaveFailureKey } from '../../harness-choice/harnessSaveFailure';
import { useHarnessSetupChoice } from '../../harness-choice/useHarnessSetupChoice';
import { useProviderAuthStatus } from '../../provider-auth/hooks/useProviderAuthStatus';
import ProviderLoginModal from '../../provider-auth/view/ProviderLoginModal';
import AgentConnectionsStep from './subcomponents/AgentConnectionsStep';
import GitConfigurationStep from './subcomponents/GitConfigurationStep';
import HarnessSetupStep from './subcomponents/HarnessSetupStep';
import OnboardingStepProgress, { type OnboardingStepId } from './subcomponents/OnboardingStepProgress';
import {
  gitEmailPattern,
  readErrorMessageFromResponse,
} from './utils';

type OnboardingProps = {
  onComplete?: () => void | Promise<void>;
};

/**
 * Only the owner can change which agents the server offers and its default
 * (`PUT /api/harness-availability` is owner-only), so only the owner gets that step.
 */
const OWNER_STEPS: readonly OnboardingStepId[] = ['git', 'harnesses', 'agents'];
const MEMBER_STEPS: readonly OnboardingStepId[] = ['git', 'agents'];

export default function Onboarding({ onComplete }: OnboardingProps) {
  const { t } = useTranslation('common');
  const { t: tSettings } = useTranslation('settings');
  const { user } = useAuth();
  const steps = user?.role === 'owner' ? OWNER_STEPS : MEMBER_STEPS;
  const harnessSetup = useHarnessSetupChoice();
  const [currentStep, setCurrentStep] = useState(0);
  const [gitName, setGitName] = useState('');
  const [gitEmail, setGitEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [activeLoginProvider, setActiveLoginProvider] = useState<ActiveBodyProvider | null>(null);
  const {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  } = useProviderAuthStatus();

  const previousActiveLoginProviderRef = useRef<ActiveBodyProvider | null | undefined>(undefined);

  const loadGitConfig = useCallback(async () => {
    try {
      const response = await authenticatedFetch('/api/user/git-config');
      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as { gitName?: string; gitEmail?: string };
      if (payload.gitName) {
        setGitName(payload.gitName);
      }
      if (payload.gitEmail) {
        setGitEmail(payload.gitEmail);
      }
    } catch (caughtError) {
      console.error('Error loading git config:', caughtError);
    }
  }, []);

  useEffect(() => {
    void loadGitConfig();
    void refreshProviderAuthStatuses();
    // Read the owner's harness switch early; the agents step waits for it (B-2050).
    void refreshHarnessAvailability();
  }, [loadGitConfig, refreshProviderAuthStatuses]);

  useEffect(() => {
    const previousProvider = previousActiveLoginProviderRef.current;
    previousActiveLoginProviderRef.current = activeLoginProvider;

    const didCloseModal = previousProvider !== undefined
      && previousProvider !== null
      && activeLoginProvider === null;

    // Refresh statuses after the login modal is closed.
    if (didCloseModal) {
      void refreshProviderAuthStatuses();
    }
  }, [activeLoginProvider, refreshProviderAuthStatuses]);

  const handleProviderLoginOpen = (provider: ActiveBodyProvider) => {
    setActiveLoginProvider(provider);
  };

  const handleLoginComplete = (exitCode: number) => {
    if (exitCode === 0 && activeLoginProvider) {
      void checkProviderAuthStatus(activeLoginProvider);
    }
  };

  /** The owner's agent choice is saved once, here; a refusal keeps the step open. */
  const saveHarnessStep = async () => {
    const failure = await harnessSetup.save();
    if (failure) {
      setErrorMessage(tSettings(harnessSaveFailureKey(failure)));
      return;
    }
    setCurrentStep((previous) => previous + 1);
  };

  const handleNextStep = async () => {
    setErrorMessage('');

    if (steps[currentStep] === 'harnesses') {
      await saveHarnessStep();
      return;
    }

    if (currentStep !== 0) {
      setCurrentStep((previous) => previous + 1);
      return;
    }

    if (!gitName.trim() || !gitEmail.trim()) {
      setErrorMessage(
        t('onboarding.errors.gitFieldsRequired', {
          defaultValue: 'Both git name and email are required.',
        }),
      );
      return;
    }

    if (!gitEmailPattern.test(gitEmail)) {
      setErrorMessage(
        t('onboarding.errors.invalidEmail', {
          defaultValue: 'Please enter a valid email address.',
        }),
      );
      return;
    }

    const saveFailedMessage = t('onboarding.errors.saveGitConfigFailed', {
      defaultValue: 'Failed to save git configuration',
    });

    setIsSubmitting(true);
    try {
      const response = await authenticatedFetch('/api/user/git-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gitName, gitEmail }),
      });

      if (!response.ok) {
        const message = await readErrorMessageFromResponse(response, saveFailedMessage);
        throw new Error(message);
      }

      setCurrentStep((previous) => previous + 1);
    } catch (caughtError) {
      setErrorMessage(caughtError instanceof Error ? caughtError.message : saveFailedMessage);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePreviousStep = () => {
    setErrorMessage('');
    setCurrentStep((previous) => previous - 1);
  };

  const handleFinish = async () => {
    const completeFailedMessage = t('onboarding.errors.completeFailed', {
      defaultValue: 'Failed to complete onboarding',
    });

    setIsSubmitting(true);
    setErrorMessage('');

    try {
      const response = await authenticatedFetch('/api/user/complete-onboarding', { method: 'POST' });
      if (!response.ok) {
        const message = await readErrorMessageFromResponse(response, completeFailedMessage);
        throw new Error(message);
      }

      await onComplete?.();
    } catch (caughtError) {
      setErrorMessage(caughtError instanceof Error ? caughtError.message : completeFailedMessage);
    } finally {
      setIsSubmitting(false);
    }
  };

  const isCurrentStepValid = currentStep === 0
    ? Boolean(gitName.trim() && gitEmail.trim() && gitEmailPattern.test(gitEmail))
    : !(steps[currentStep] === 'harnesses' && harnessSetup.awaitingFirstAnswer);
  const isBusy = isSubmitting || harnessSetup.saving;

  return (
    <>
      <div className="flex min-h-screen items-center justify-center bg-background p-4">
        <div className="w-full max-w-2xl">
          <OnboardingStepProgress steps={steps} currentStep={currentStep} />

          <div className="rounded-lg border border-border bg-card p-8 shadow-lg">
            {steps[currentStep] === 'git' ? (
              <GitConfigurationStep
                gitName={gitName}
                gitEmail={gitEmail}
                isSubmitting={isSubmitting}
                onGitNameChange={setGitName}
                onGitEmailChange={setGitEmail}
              />
            ) : steps[currentStep] === 'harnesses' ? (
              <HarnessSetupStep setup={harnessSetup} />
            ) : (
              <AgentConnectionsStep
                providerStatuses={providerAuthStatus}
                onOpenProviderLogin={handleProviderLoginOpen}
              />
            )}

            {errorMessage && (
              <div role="alert" className="mt-6 rounded-lg border border-red-300 bg-red-100 p-4 dark:border-red-800 dark:bg-red-900/20">
                <p className="text-sm text-red-700 dark:text-red-400">{errorMessage}</p>
              </div>
            )}

            <div className="mt-8 flex items-center justify-between border-t border-border pt-6">
              <button
                onClick={handlePreviousStep}
                disabled={currentStep === 0 || isBusy}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-muted-foreground transition-colors duration-200 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                {/* T-1139: يشير إلى «السابق»، فينعكس في RTL بنسق المشروع
                    (‏rtl:rotate-180) وإلا أشار عكس اتجاه القراءة. */}
                <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
                {t('onboarding.buttons.previous', { defaultValue: 'Previous' })}
              </button>

              <div className="flex items-center gap-3">
                {currentStep < steps.length - 1 ? (
                  <button
                    onClick={handleNextStep}
                    disabled={!isCurrentStepValid || isBusy}
                    className="flex items-center gap-2 rounded-lg bg-blue-600 px-6 py-3 font-medium text-white transition-colors duration-200 hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400"
                  >
                    {isBusy ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t('onboarding.buttons.saving', { defaultValue: 'Saving...' })}
                      </>
                    ) : (
                      <>
                        {t('onboarding.buttons.next', { defaultValue: 'Next' })}
                        <ChevronRight className="h-4 w-4 rtl:rotate-180" />
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    onClick={handleFinish}
                    disabled={isSubmitting}
                    className="flex items-center gap-2 rounded-lg bg-green-600 px-6 py-3 font-medium text-white transition-colors duration-200 hover:bg-green-700 disabled:cursor-not-allowed disabled:bg-green-400"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t('onboarding.buttons.completing', { defaultValue: 'Completing...' })}
                      </>
                    ) : (
                      <>
                        <Check className="h-4 w-4" />
                        {t('onboarding.buttons.complete', { defaultValue: 'Complete Setup' })}
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {activeLoginProvider && (
        <ProviderLoginModal
          isOpen={Boolean(activeLoginProvider)}
          onClose={() => setActiveLoginProvider(null)}
          provider={activeLoginProvider}
          onComplete={handleLoginComplete}
        />
      )}
    </>
  );
}
