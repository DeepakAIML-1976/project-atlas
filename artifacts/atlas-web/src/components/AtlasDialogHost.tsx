import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

type DialogRequest =
  | {
      id: number;
      kind: 'alert';
      title: string;
      message: string;
      resolve: () => void;
    }
  | {
      id: number;
      kind: 'confirm';
      title: string;
      message: string;
      confirmLabel?: string;
      danger?: boolean;
      resolve: (accepted: boolean) => void;
    };

let nextDialogId = 1;
const dialogQueue: DialogRequest[] = [];
let notifyQueueChanged: (() => void) | null = null;
let previouslyFocusedElement: HTMLElement | null = null;

function requestElectronRefocus(target?: HTMLElement | null) {
  try {
    const desktop = (window as any).atlasDesktop;
    if (desktop?.focusWindow) {
      void Promise.resolve(desktop.focusWindow()).finally(() => {
        if (target && typeof target.focus === 'function' && document.contains(target)) {
          target.focus();
        }
      });
      return;
    }
  } catch {
    // ignore bridge errors
  }
  try {
    window.focus();
    if (target && typeof target.focus === 'function' && document.contains(target)) {
      setTimeout(() => target.focus(), 0);
    }
  } catch {
    // ignore
  }
}

function enqueueDialog(req: DialogRequest) {
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    previouslyFocusedElement = document.activeElement;
  }
  dialogQueue.push(req);
  notifyQueueChanged?.();
}

function inferAlertTitle(message: string): string {
  const firstLine = (message.split(/\r?\n/)[0] || '').trim();
  if (/error|failed/i.test(firstLine)) return 'Action Notice';
  if (/complete|saved|armed|verified|active|refreshed|regenerated|cleared/i.test(firstLine)) {
    return 'Workspace Update';
  }
  return 'Project Atlas Notice';
}

export function atlasAlert(message: string, title?: string): Promise<void> {
  const text = String(message ?? '');
  return new Promise<void>((resolve) => {
    enqueueDialog({
      id: nextDialogId++,
      kind: 'alert',
      title: title || inferAlertTitle(text),
      message: text,
      resolve,
    });
  });
}

export function atlasConfirm(
  message: string,
  options?: { title?: string; confirmLabel?: string; danger?: boolean },
): Promise<boolean> {
  const text = String(message ?? '');
  const isDelete = /delete|clear|remove|purge/i.test(text);
  return new Promise<boolean>((resolve) => {
    enqueueDialog({
      id: nextDialogId++,
      kind: 'confirm',
      title: options?.title || (isDelete ? 'Confirm Deletion' : 'Please Confirm'),
      message: text,
      confirmLabel: options?.confirmLabel || (isDelete ? 'Confirm' : 'Continue'),
      danger: options?.danger ?? isDelete,
      resolve,
    });
  });
}

let globalsInstalled = false;

/**
 * Prevents Electron on Windows from ever opening a native synchronous Win32 MessageBox
 * via window.alert() — which permanently corrupts Chromium RenderWidgetHostViewAura
 * keyboard focus and makes every <input> and <textarea> uneditable.
 */
export function installElectronSafeDialogs() {
  if (globalsInstalled || typeof window === 'undefined') return;
  globalsInstalled = true;

  const origConfirm = window.confirm.bind(window);

  window.alert = (message?: any) => {
    void atlasAlert(String(message ?? ''));
  };

  // Fallback safety net in case any third-party code calls synchronous window.confirm()
  window.confirm = (message?: string): boolean => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const result = origConfirm(message);
    setTimeout(() => requestElectronRefocus(active), 10);
    return result;
  };
}

export function AtlasDialogHost() {
  const [, setTick] = useState(0);

  useEffect(() => {
    installElectronSafeDialogs();
    notifyQueueChanged = () => setTick((n) => n + 1);

    // Global click-to-edit focus recovery for Electron on Windows:
    // If the OS frame or webContents lost keyboard focus, clicking any editable control
    // proactively restores webContents focus and focuses the clicked input/textarea.
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const editable = target.closest(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select, [contenteditable="true"]',
      ) as HTMLElement | null;
      if (!editable) return;
      if ((editable as HTMLInputElement).disabled || (editable as HTMLInputElement).readOnly) return;

      if (!document.hasFocus()) {
        requestElectronRefocus(editable);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      notifyQueueChanged = null;
      window.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, []);

  const current = dialogQueue[0] || null;

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissCurrent(false);
      } else if (e.key === 'Enter' && current.kind === 'alert') {
        e.preventDefault();
        dismissCurrent(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current?.id]);

  function dismissCurrent(accepted: boolean) {
    const finished = dialogQueue.shift();
    setTick((n) => n + 1);
    if (finished) {
      if (finished.kind === 'alert') {
        finished.resolve();
      } else {
        finished.resolve(accepted);
      }
    }
    if (dialogQueue.length === 0) {
      const toRestore = previouslyFocusedElement;
      previouslyFocusedElement = null;
      setTimeout(() => requestElectronRefocus(toRestore), 0);
    }
  }

  if (!current || typeof document === 'undefined') return null;

  const isError = /error|failed/i.test(current.message) || (current.kind === 'confirm' && current.danger);
  const isSuccess =
    !isError && /complete|saved|armed|verified|active|regenerated|refreshed/i.test(current.message);

  return createPortal(
    <div
      className="dialog-backdrop"
      style={{ zIndex: 9999 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          dismissCurrent(false);
        }
      }}
    >
      <div
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={current.title}
        style={{ maxWidth: 480, padding: '22px 24px' }}
      >
        <div className="dialog-head" style={{ marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {isError ? (
              <AlertTriangle size={20} color="#dc2626" />
            ) : isSuccess ? (
              <CheckCircle2 size={20} color="#16a34a" />
            ) : (
              <Info size={20} color="#2563eb" />
            )}
            <div>
              <div className="eyebrow">PROJECT ATLAS</div>
              <h2 style={{ fontSize: 21, margin: '2px 0 0' }}>{current.title}</h2>
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => dismissCurrent(false)}
            aria-label="Close notice"
          >
            <X size={18} />
          </button>
        </div>

        <div
          style={{
            fontSize: 13,
            lineHeight: 1.6,
            color: '#302b3f',
            whiteSpace: 'pre-line',
            background: '#f8f5ee',
            border: '1px solid #e5dfd5',
            borderRadius: 8,
            padding: '12px 14px',
          }}
        >
          {current.message}
        </div>

        <div className="dialog-actions" style={{ marginTop: 18 }}>
          {current.kind === 'confirm' ? (
            <>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => dismissCurrent(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                autoFocus
                className={`btn ${current.danger ? 'btn-danger' : 'btn-primary'}`}
                onClick={() => dismissCurrent(true)}
              >
                {current.confirmLabel || 'Confirm'}
              </button>
            </>
          ) : (
            <button
              type="button"
              autoFocus
              className="btn btn-primary"
              onClick={() => dismissCurrent(true)}
            >
              OK
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
