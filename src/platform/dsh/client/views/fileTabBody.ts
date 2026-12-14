/**
 * Centre workbench tab body for viewing and editing a single remote file.
 *
 * Preserves unsaved edits in `tabState.ts` across tab switches and tracks dirty state
 * so the tab strip can show an indicator and guard accidental closes.
 */

import React, { type ReactElement } from 'react';

import { callRpc, listenSftpProgress, postDiagnostic } from '../channel';
import { fileActionsFrom, type FileActionsService } from '../body';
import {
  asFailure,
  saveBytes,
  sftpFileText,
  sftpWriteResult,
  type SftpFileMode,
  type SftpFilePaneState,
  type Translate
} from '../models';
import { useSessionConnectionInfo } from '../sessions';
import {
  clearTabState,
  readFileEditorState,
  saveFileEditorState,
  setTabDirty
} from '../tabState';
import { renderConfirmDialog, type ConfirmDialogProps } from './dialogs';
import { renderSftpFileView } from './sftpFile';
import { h } from './shared';

export interface AtTerminalFileTabBodyProps extends Record<string, unknown> {
  t: Translate;
  tabKey: string;
  sessionId: string;
  hostTerminalId?: string;
  serverId?: string;
  serverLabel?: string;
  filePath: string;
  initialMode: SftpFileMode;
  onModeChange?: (mode: SftpFileMode) => void;
  onCloseTab: () => void;
  fileActions?: () => FileActionsService | undefined;
}

interface PendingConfirm {
  request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>;
  resolve(answer: boolean): void;
}

function base64Blob(base64: string): Blob {
  let bytes: Uint8Array;
  if (typeof (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array }).fromBase64 === 'function') {
    bytes = (Uint8Array as unknown as { fromBase64: (value: string) => Uint8Array }).fromBase64(base64);
  } else {
    const binary = atob(base64);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes as unknown as BlobPart], { type: 'application/x-at-terminal-file' });
}

export function AtTerminalFileTabBody(props: AtTerminalFileTabBodyProps): ReactElement {
  const { t, tabKey, filePath } = props;
  const sessionInfo = useSessionConnectionInfo(props.sessionId);
  const terminalId = sessionInfo.hostTerminalId !== '' ? sessionInfo.hostTerminalId : (props.hostTerminalId ?? '');

  const restored = readFileEditorState(tabKey);
  const [pane, setPane] = React.useState<SftpFilePaneState>(
    restored?.pane ?? { kind: 'pending', path: filePath, mode: props.initialMode }
  );
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null);
  const [download, setDownload] = React.useState<
    { kind: 'idle' } | { kind: 'pending'; percent?: number } | { kind: 'failed'; code: string; message: string }
  >({ kind: 'idle' });
  const loadedOnceRef = React.useRef(restored?.pane.kind === 'ready');

  const requestConfirm = (
    request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>
  ): Promise<boolean> => new Promise<boolean>((resolve) => setConfirm({ request, resolve }));

  const answerConfirm = (answer: boolean): void => {
    const pending = confirm;
    if (pending === null) return;
    setConfirm(null);
    pending.resolve(answer);
  };

  const loadGenerationRef = React.useRef(0);

  const loadFile = (mode: SftpFileMode): void => {
    const generation = loadGenerationRef.current + 1;
    loadGenerationRef.current = generation;
    if (terminalId === '') {
      setPane({
        kind: 'failed',
        path: filePath,
        mode,
        code: 'no-active-terminal',
        message: t('workspace.fileNoSession')
      });
      return;
    }
    setPane({ kind: 'pending', path: filePath, mode });
    callRpc('sftp.readFile', { path: filePath, terminalId }).then(
      (result) => {
        if (loadGenerationRef.current !== generation) return;
        const file = sftpFileText(result);
        setPane({ kind: 'ready', path: filePath, mode, file, draft: file.text, dirty: false, save: { kind: 'idle' } });
      },
      (error: unknown) => {
        if (loadGenerationRef.current !== generation) return;
        const failure = asFailure(error);
        setPane({ kind: 'failed', path: filePath, mode, code: failure.code, message: failure.message });
      }
    );
  };

  React.useEffect(() => {
    if (loadedOnceRef.current) return;
    if (terminalId === '') {
      setPane({
        kind: 'failed',
        path: filePath,
        mode: props.initialMode,
        code: 'no-active-terminal',
        message: t('workspace.fileNoSession')
      });
      return;
    }
    loadedOnceRef.current = true;
    loadFile(props.initialMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabKey, terminalId, filePath]);

  // Persist editor draft and publish tab dirty flag
  React.useEffect(() => {
    saveFileEditorState(tabKey, { pane });
    setTabDirty(tabKey, pane.kind === 'ready' && pane.dirty);
  }, [tabKey, pane]);

  const handleSave = (overwrite: boolean): void => {
    if (pane.kind !== 'ready') return;
    if (terminalId === '') {
      setPane({
        ...pane,
        save: { kind: 'failed', code: 'no-active-terminal', message: t('workspace.fileNoSession') }
      });
      return;
    }
    const savedDraft = pane.draft;
    setPane({ ...pane, save: { kind: 'pending' } });
    callRpc('sftp.writeFile', {
      path: pane.path,
      text: savedDraft,
      eol: pane.file.eol,
      expectedSize: pane.file.size,
      expectedModifiedAt: pane.file.modifiedAt,
      overwrite,
      terminalId
    }).then(
      (result) => {
        const written = sftpWriteResult(result);
        setPane((current) =>
          current.kind !== 'ready' || current.path !== pane.path
            ? current
            : {
                ...current,
                file: { ...current.file, text: savedDraft, size: written.size, modifiedAt: written.modifiedAt },
                dirty: current.draft !== savedDraft,
                save: { kind: 'saved', size: written.size }
              }
        );
      },
      (error: unknown) => {
        const failure = asFailure(error);
        setPane((current) =>
          current.kind !== 'ready' || current.path !== pane.path
            ? current
            : {
                ...current,
                save:
                  failure.code === 'sftp-conflict'
                    ? { kind: 'conflict', message: failure.message }
                    : { kind: 'failed', ...failure }
              }
        );
      }
    );
  };

  const handleDownload = (): void => {
    if (download.kind === 'pending') return;
    if (terminalId === '') {
      setDownload({ kind: 'failed', code: 'no-active-terminal', message: t('workspace.fileNoSession') });
      return;
    }
    const fileName = filePath.split('/').filter(Boolean).pop() || 'remote-file';
    const transferId = `sftp-tab-dl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setDownload({ kind: 'pending', percent: 0 });
    const stopProgress = listenSftpProgress(transferId, ({ percent }) => {
      setDownload((prev) => (prev.kind === 'pending' ? { kind: 'pending', percent } : prev));
    });
    callRpc('sftp.download', { path: filePath, terminalId, transferId }).then(
      async (result) => {
        stopProgress();
        const payload = (result ?? {}) as { name?: unknown; base64?: unknown };
        const name = typeof payload.name === 'string' && payload.name !== '' ? payload.name : fileName;
        const base64 = typeof payload.base64 === 'string' ? payload.base64 : '';
        try {
          const fileActions = fileActionsFrom(props);
          if (fileActions === undefined) {
            saveBytes(name, base64);
          } else {
            await fileActions.save(
              {
                read: async () => base64Blob(base64),
                name,
                mediaType: 'application/x-at-terminal-file'
              },
              'download'
            );
          }
          setDownload({ kind: 'idle' });
        } catch (error) {
          postDiagnostic('warn', `fileActions.save failed: ${String((error as Error)?.message ?? error)}`, 'sftp-download', null, null);
          try {
            saveBytes(name, base64);
            setDownload({ kind: 'idle' });
          } catch (fallbackError) {
            setDownload({ kind: 'failed', ...asFailure(fallbackError) });
          }
        }
      },
      (error: unknown) => {
        stopProgress();
        setDownload({ kind: 'failed', ...asFailure(error) });
      }
    );
  };

  const handleClose = (): void => {
    void (async () => {
      if (pane.kind === 'ready' && pane.dirty) {
        const discard = await requestConfirm({
          title: t('dialog.confirmDiscardTitle'),
          message: t('workspace.fileCloseConfirm', { name: filePath }),
          confirmLabel: t('sftp.discard'),
          danger: true
        });
        if (!discard) return;
      }
      clearTabState(tabKey, 'file');
      props.onCloseTab();
    })();
  };

  return h(
    'div',
    { className: 'att-root att-workspace-surface', 'data-at-terminal-body': 'file' },
    renderSftpFileView({
      t,
      visible: true,
      mode: 'sftp',
      onMode: () => undefined,
      hideNav: true,
      serverLabel: props.serverLabel,
      pane,
      onDraft: (value) =>
        setPane((current) =>
          current.kind !== 'ready' ? current : { ...current, draft: value, dirty: value !== current.file.text }
        ),
      onEdit: () => {
        setPane((current) => (current.kind !== 'ready' ? current : { ...current, mode: 'edit', save: { kind: 'idle' } }));
        props.onModeChange?.('edit');
      },
      onRevert: () => {
        setPane((current) =>
          current.kind !== 'ready'
            ? current
            : { ...current, mode: 'view', draft: current.file.text, dirty: false, save: { kind: 'idle' } }
        );
        props.onModeChange?.('view');
      },
      onSave: handleSave,
      onReload: () => loadFile(pane.mode),
      onClose: handleClose,
      onDownload: handleDownload,
      downloading: download.kind === 'pending',
      downloadPercent: download.kind === 'pending' ? download.percent : undefined,
      downloadFailure: download.kind === 'failed' ? download : null,
      tree: null,
      split: false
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
