import type { RoomDevice, Viewport } from '@lessonboard/shared';

export function drawViewOutlines(host: HTMLElement, local: Viewport, devices: RoomDevice[]) {
  host.replaceChildren();
  const sx = host.clientWidth / local.width, sy = host.clientHeight / local.height;
  const labels: { x: number; y: number }[] = [];
  for (const device of devices) {
    const view = device.viewport; if (!view) continue;
    const x = (view.x - local.x) * sx, y = (view.y - local.y) * sy, width = view.width * sx, height = view.height * sy;
    const colour = device.role === 'tutor' ? '#1f5fd6' : '#8c3ca6', label = `${device.name} · ${device.device}`;
    const outline = document.createElement('div'); outline.className = 'viewport-outline'; outline.dataset.deviceId = device.id; outline.setAttribute('aria-label', `${label} view`);
    Object.assign(outline.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, borderColor: colour });
    const badge = document.createElement('span'); badge.className = 'viewport-label';
    const outside = x > host.clientWidth || y > host.clientHeight || x + width < 0 || y + height < 0;
    badge.textContent = `${outside ? '↗ ' : ''}${label}`;
    const labelX = Math.max(4, Math.min(host.clientWidth - 180, x + 4)); let labelY = Math.max(4, Math.min(host.clientHeight - 28, y + 4));
    while (labels.some(label => Math.abs(label.x - labelX) < 180 && Math.abs(label.y - labelY) < 24) && labelY < host.clientHeight - 52) labelY += 24;
    labels.push({ x: labelX, y: labelY }); Object.assign(badge.style, { left: `${labelX}px`, top: `${labelY}px`, background: colour });
    host.append(outline, badge);
  }
}
