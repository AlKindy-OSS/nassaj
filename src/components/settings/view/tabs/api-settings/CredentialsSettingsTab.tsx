import { useTranslation } from 'react-i18next';

import { useCredentialsSettings } from '../../../hooks/useCredentialsSettings';
import { useExternalApiAccess } from '../../../hooks/useExternalApiAccess';
import SettingsReadFailure from '../../SettingsReadFailure';
import { connectorStepUpErrorKey, retryAfterText } from '../connectorStepUpClient';
import StepUpDialog from '../StepUpDialog';

import ApiKeySsoWindowSection from './sections/ApiKeySsoWindowSection';
import ApiKeysSection from './sections/ApiKeysSection';
import ExternalApiSection from './sections/ExternalApiSection';
import NewApiKeyAlert from './sections/NewApiKeyAlert';

export default function CredentialsSettingsTab() {
  const { t } = useTranslation('settings');
  const externalApi = useExternalApiAccess();
  const {
    apiKeys,
    loading,
    retry,
    loadFailed,
    copyFailed,
    showNewKeyForm,
    setShowNewKeyForm,
    newKeyName,
    setNewKeyName,
    copiedKey,
    newlyCreatedKey,
    createApiKey,
    deleteApiKey,
    toggleApiKey,
    copyToClipboard,
    dismissNewlyCreatedKey,
    cancelNewApiKeyForm,
    stepUp,
  } = useCredentialsSettings({
    confirmDeleteApiKeyText: t('apiKeys.confirmDelete'),
  });

  // رفضٌ خارج حوار التأكيد (حدّ المعدّل، كلمة مرور يجب تغييرها، تعذّر الخادم…):
  // رسالة التأكيد المشتركة إن كان للرمز رسالة، وإلا رسالة الحفظ العامة.
  const stepUpText = (key: string, options?: Record<string, unknown>) => t(`connectorsSettings.stepUp.${key}`, options);
  const actionError = stepUp.actionError;
  const actionErrorKey = actionError ? connectorStepUpErrorKey(actionError.code) : '';
  const actionErrorText = actionError ? [
    actionErrorKey === 'errors.generic' ? t('apiKeys.errors.failed') : stepUpText(actionErrorKey),
    actionError.retryAfterSeconds ? retryAfterText(stepUpText, actionError.retryAfterSeconds) : '',
  ].filter(Boolean).join(' ') : null;

  // حالة الانتظار بنفس صيغة الفراغ في هذا النطاق كلّه: نصٌّ رمادي متمركز
  // بحشوٍ رأسي — كما يفعل الأصل تحت قوائمه الفارغة.
  if (loading || externalApi.loading) {
    return (
      <p className="py-6 text-center text-[13px] leading-relaxed text-muted-foreground">
        {t('apiKeys.loading')}
      </p>
    );
  }

  if (externalApi.loadFailed) {
    return <SettingsReadFailure message={t('readFailure.access')} retry={externalApi.retry} />;
  }

  return (
    <div className="space-y-8">
      <ExternalApiSection
        enabled={externalApi.enabled}
        canManage={externalApi.canManage}
        saving={externalApi.saving}
        error={externalApi.error}
        onChange={(next) => { void externalApi.setExternalApiEnabled(next); }}
      />

      {/* ‏T-1242: قائمة المفاتيح لا تُعرض والسطح مطفأ. مفتاحٌ يُولَّد على بابٍ
          مغلق يبدو صالحاً ثم يردّ 404 عند أول استعمال — والحالة الوحيدة الصادقة
          هي ألّا يُعرض ما لا يعمل. */}
      {externalApi.enabled && (
        <>
          {newlyCreatedKey && (
            <NewApiKeyAlert
              apiKey={newlyCreatedKey}
              copiedKey={copiedKey}
              onCopy={copyToClipboard}
              onDismiss={dismissNewlyCreatedKey}
            />
          )}

          {copyFailed && <p role="alert" className="text-[13px] text-danger">{t('readFailure.copy')}</p>}
          {loadFailed ? <SettingsReadFailure message={t('readFailure.keys')} retry={retry} /> : (
            <ApiKeysSection
              apiKeys={apiKeys}
              showNewKeyForm={showNewKeyForm}
              newKeyName={newKeyName}
              onShowNewKeyFormChange={setShowNewKeyForm}
              onNewKeyNameChange={setNewKeyName}
              onCreateApiKey={createApiKey}
              onCancelCreateApiKey={cancelNewApiKeyForm}
              onToggleApiKey={toggleApiKey}
              onDeleteApiKey={deleteApiKey}
              errorText={actionErrorText}
            />
          )}
        </>
      )}

      {/* ADR-240 D6: إنشاء مفتاح أو إعادة تفعيله يحتاج تأكيد الهوية — كلمة المرور
          أو مفتاح المرور، أو مزوّد الهوية لأعضاء الدخول الموحّد. */}
      {stepUp.prompt && stepUp.adapter && (
        <StepUpDialog
          open
          adapter={stepUp.adapter}
          title={stepUpText('title')}
          description={t('apiKeys.stepUp.description')}
          methods={stepUp.prompt.methods}
          initialErrorCode={stepUp.prompt.initialErrorCode}
          onClose={stepUp.closePrompt}
          onVerified={stepUp.closePrompt}
        />
      )}

      {/* ‏T-1946: مدة صلاحية مفاتيح أعضاء الدخول الموحّد — للمالك وحده، فالخادم يردّ 403
          لغيره؛ `canManage` هو نفس حكم المالك في المفتاح الرئيسي. يبقى ظاهراً والسطح
          مطفأ ليضبطه المالك قبل التشغيل، مع تنبيه بأنه لا يسري الآن. */}
      {externalApi.canManage && <ApiKeySsoWindowSection externalApiEnabled={externalApi.enabled} />}
    </div>
  );
}
