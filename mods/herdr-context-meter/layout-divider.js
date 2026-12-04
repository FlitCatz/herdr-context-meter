/** @typedef {{ width?: number, color?: string }} Line */
/** @typedef {{ hidden?: boolean, divider?: Line | null, gap?: number, padding?: number | number[], border?: Line | null }} Look */
/** @typedef {Look & {
 *   id: string, type: string, active?: string, children?: LayoutNode[],
 *   content?: { mod?: string, props?: Record<string, unknown> },
 *   options?: Record<string, { kind: string, set?: Record<string, Record<string, Look>> }>,
 * }} LayoutNode */

/** @param {Record<string, unknown> | undefined} props */
function propsKey(props) {
  return JSON.stringify(props ?? {}, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}

/**
 * Herdr exposes the saved layout and selected options separately. Resolve the fields
 * that affect adjacency before walking the shown branches of the layout. Without a
 * resolved options snapshot the divider cannot be confirmed, so report none.
 * @param {unknown} layout
 * @param {Record<string, boolean | string> | undefined} selected
 * @param {Record<string, unknown>} settings
 * @param {Record<string, string>} theme
 */
export function hasLayoutDividerAboveAgents(layout, selected, settings, theme) {
  const root = /** @type {LayoutNode | undefined} */ (layout);
  if (!root || !selected || typeof selected !== "object" || Array.isArray(selected)) return false;
  const patches = Object.entries(root.options ?? {}).flatMap(([key, option]) => {
    const value = selected[key];
    if (value === undefined) return [];
    const patch = option.set?.[option.kind === "switch" ? (value ? "on" : "off") : String(value)];
    return patch ? [patch] : [];
  });
  /** @param {LayoutNode} node */
  const effective = (node) => patches.length ? Object.assign({}, node, ...patches.map((patch) => patch[node.id])) : node;
  /** @param {Line | null | undefined} line */
  const painted = (line) => {
    if (!(line?.width > 0)) return false;
    const color = theme[line.color] ?? line.color;
    return /^#[a-f\d]{6}([a-f\d]{2})?$/i.test(color) && !/^#[a-f\d]{6}00$/i.test(color);
  };

  const currentProps = propsKey(settings);
  let matches = 0;
  let adjacent = false;
  /**
   * @param {LayoutNode} node
   * @param {boolean} dividerAbove
   */
  function visit(node, dividerAbove) {
    if (node.hidden) return;
    if (node.type === "block") {
      if (node.content?.mod === "herdr-context-meter" && propsKey(node.content.props) === currentProps) {
        matches++;
        const topPadding = Array.isArray(node.padding) ? node.padding[0] : node.padding;
        adjacent = dividerAbove && !(topPadding > 0) && !(node.border?.width > 0);
      }
      return;
    }
    const children = (node.children ?? []).map(effective).filter((child) => !child.hidden);
    if (node.type === "stack") {
      const active = children.find((child) => child.id === node.active) ?? children[0];
      if (active) visit(active, false);
      return;
    }
    const divider = node.type === "column" && !(node.gap > 0) && painted(node.divider);
    children.forEach((child, index) => visit(child, divider && index > 0));
  }

  visit(effective(root), false);
  // Herdr does not expose this instance's block ID. Keep the line if its props
  // cannot distinguish the copy from another visible block.
  return matches === 1 && adjacent;
}
