import { isFullscreen, toggleFullscreen, enterWindowFullscreen } from '../fullscreen';
import { tr } from '../i18n';
import { openContextMenu } from './context-menu';
import { showToast } from './toast';

export function fullscreenMenu(anchor: HTMLElement) {
  const toggle = () =>
    void toggleFullscreen().catch(() =>
      showToast(tr('Full screen unavailable', 'تمام‌صفحه در دسترس نیست'), 'error')
    );
  if (isFullscreen()) return toggle();
  const rect = anchor.getBoundingClientRect();
  openContextMenu(rect.left, rect.bottom + 6, [
    { kind: 'action', id: 'full', label: tr('Full screen', 'تمام‌صفحه'), icon: 'expand', shortcut: 'F11', run: toggle },
    {
      kind: 'action',
      id: 'window',
      label: tr('Full screen (in window)', 'تمام‌صفحه در پنجره'),
      icon: 'rectangle',
      run: enterWindowFullscreen,
    },
  ], { shieldOutside: false });
}
