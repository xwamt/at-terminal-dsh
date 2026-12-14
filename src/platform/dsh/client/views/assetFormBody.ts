/**
 * Centre workbench tab body for creating or editing a server asset.
 *
 * Reuses `renderFormView` inside the centre column, keeps unsaved drafts across tab switches
 * via `tabState.ts`, and notifies the workspace on save so the left rail refreshes immediately.
 */

import React, { type ReactElement } from 'react';

import { callRpc } from '../channel';
import { useHostRead } from '../body';
import {
  asFailure,
  buildServerInput,
  emptyForm,
  formFromServer,
  serverViews,
  text,
  validateForm,
  type FormModel,
  type Translate
} from '../models';
import {
  clearTabState,
  readAssetFormState,
  saveAssetFormState,
  setTabDirty
} from '../tabState';
import { renderConfirmDialog, type ConfirmDialogProps } from './dialogs';
import { renderFormView, type SaveDone, type SaveFailed, type SaveState } from './form';
import { h } from './shared';

export interface AtTerminalAssetFormBodyProps {
  t: Translate;
  tabKey: string;
  serverId: string;
  catalogRevision: number;
  onSaved: (savedServerId: string, label: string) => void;
  onCancel: () => void;
}

interface ServerListResult {
  servers?: unknown;
  groups?: string[];
}

interface PendingConfirm {
  request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>;
  resolve(answer: boolean): void;
}

function formsDiffer(left: FormModel, right: FormModel): boolean {
  return (Object.keys(left) as Array<keyof FormModel>).some((field) => left[field] !== right[field]);
}

export function AtTerminalAssetFormBody(props: AtTerminalAssetFormBodyProps): ReactElement {
  const { t, tabKey, serverId } = props;
  const isNew = serverId === '';
  const serversState = useHostRead<ServerListResult>('servers.list', props.catalogRevision);
  const servers = serversState.kind === 'ok' ? serverViews(serversState.result) : [];
  const groups =
    serversState.kind === 'ok' && Array.isArray(serversState.result.groups)
      ? serversState.result.groups
      : [];

  const restored = readAssetFormState(tabKey);
  const [form, setForm] = React.useState<FormModel>(restored?.form ?? emptyForm());
  const baselineRef = React.useRef<FormModel>(restored?.baseline ?? emptyForm());
  const hydratedRef = React.useRef(restored !== undefined || isNew);

  const [formError, setFormError] = React.useState<{ field: string; message: string } | null>(null);
  const [saveState, setSaveState] = React.useState<SaveState | SaveDone | SaveFailed>({ kind: 'idle' });
  const [showPassword, setShowPassword] = React.useState(false);
  const [groupMenuOpen, setGroupMenuOpen] = React.useState(false);
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null);

  React.useEffect(() => {
    if (hydratedRef.current || serversState.kind !== 'ok') return;
    const match = servers.find((entry) => text(entry.id) === serverId);
    if (match !== undefined) {
      const initial = formFromServer(match);
      hydratedRef.current = true;
      baselineRef.current = initial;
      setForm(initial);
    }
  }, [serversState.kind, servers, serverId]);

  const dirty = formsDiffer(form, baselineRef.current);

  React.useEffect(() => {
    saveAssetFormState(tabKey, { form, baseline: baselineRef.current, dirty });
    setTabDirty(tabKey, dirty);
  }, [tabKey, form, dirty]);

  const requestConfirm = (
    request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>
  ): Promise<boolean> => new Promise<boolean>((resolve) => setConfirm({ request, resolve }));

  const answerConfirm = (answer: boolean): void => {
    const pending = confirm;
    if (pending === null) return;
    setConfirm(null);
    pending.resolve(answer);
  };

  const handleSave = (): void => {
    if (saveState.kind === 'pending') return;
    const creating = form.id === '' && isNew;
    const problem = validateForm(t, form, creating);
    if (problem !== null) {
      setFormError(problem);
      return;
    }
    setFormError(null);
    setSaveState({ kind: 'pending' });
    callRpc('servers.save', { server: buildServerInput(form, creating) }).then(
      (result) => {
        const payload = (result ?? {}) as { id?: unknown; label?: unknown };
        const savedId = text(payload.id) || form.id || serverId;
        const label = text(payload.label) || form.label.trim();
        clearTabState(tabKey, 'assetForm');
        props.onSaved(savedId, label);
      },
      (error: unknown) => setSaveState({ kind: 'failed', ...asFailure(error) })
    );
  };

  const handleCancel = (): void => {
    void (async () => {
      if (dirty) {
        const discard = await requestConfirm({
          title: t('dialog.confirmDiscardTitle'),
          message: t('form.discardConfirm'),
          confirmLabel: t('form.discard'),
          danger: true
        });
        if (!discard) return;
      }
      clearTabState(tabKey, 'assetForm');
      props.onCancel();
    })();
  };

  return h(
    'div',
    { className: 'att-root att-workspace-surface', 'data-at-terminal-body': 'form' },
    renderFormView({
      t,
      form,
      isNew,
      groups,
      servers,
      showPassword,
      groupMenuOpen,
      formError,
      saveState,
      hideToolbar: true,
      onField: (field, value) => {
        setFormError(null);
        setForm((previous) => ({ ...previous, [field]: value }));
      },
      onCheck: (field, value) => setForm((previous) => ({ ...previous, [field]: value })),
      onAuthType: (value) => setForm((previous) => ({ ...previous, authType: value })),
      onTogglePassword: () => setShowPassword((previous) => !previous),
      onToggleGroupMenu: () => setGroupMenuOpen((previous) => !previous),
      onPickGroup: (name) => {
        setForm((previous) => ({ ...previous, group: name }));
        setGroupMenuOpen(false);
      },
      onSave: handleSave,
      onCancel: handleCancel,
      onBack: handleCancel
    }),
    confirm !== null
      ? renderConfirmDialog({
          t,
          ...confirm.request,
          onConfirm: () => answerConfirm(true),
          onClose: () => answerConfirm(false)
        })
      : null
  );
}
