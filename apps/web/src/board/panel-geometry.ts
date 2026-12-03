export type PanelBox = { x: number; y: number; width: number; height: number };
/** Keep the whole panel reachable after docking video, resizing, or rotating a device. */
export function constrainPanel(box: PanelBox, area: { width: number; height: number }): PanelBox {
  const availableWidth = Math.max(0, area.width - 16), availableHeight = Math.max(0, area.height - 16);
  const width = Math.min(availableWidth, Math.max(286, box.width)), height = Math.min(availableHeight, Math.max(280, box.height));
  return { width, height, x: Math.max(8, Math.min(area.width - width - 8, box.x)), y: Math.max(8, Math.min(area.height - height - 8, box.y)) };
}
