/**
 * Unified Guidelines & Snapping Configuration
 * Governs all visual guides and magnetic snapping behaviors across veditor:
 * - New Smart Object Guidelines (page center/margins, object edges/centers, equal spacing)
 * - Existing Shape & Drawing Guides (axis alignment, symmetry axis, 90° right-angle markers,
 *   default 15° angle snap, and endpoint auto-connect)
 * - Virtual Ruler Guides (edge magnetic snapping & angle detents)
 */

export type SmartSnapStrength = 'off' | 'subtle' | 'balanced' | 'strong';

export interface GuidesSettings {
  /** Master ON/OFF switch for all visual guides and magnetic snapping. */
  enabled: boolean;

  // --- Smart Object Guidelines (Move / Resize) ---
  /** Snap & show guides for page horizontal/vertical center and standard page margins. */
  smartPageCenter: boolean;
  /** Snap & show guides when aligning an annotation's edges with sibling annotations. */
  smartObjectEdges: boolean;
  /** Snap & show guides when aligning an annotation's center with sibling annotations. */
  smartObjectCenters: boolean;
  /** Snap & show distance callouts when spacing matches between adjacent annotations. */
  smartEqualSpacing: boolean;
  /** Magnetic pull radius when moving/resizing ('off' keeps visual-only guides with zero snap pull). */
  smartSnapStrength: SmartSnapStrength;

  // --- Existing Shape & Drawing Guidelines ---
  /** Show subtle horizontal/vertical axis alignment guides when drawing or adjusting shapes. */
  shapeAlignment: boolean;
  /** Show violet symmetry axis guides when a triangle, polygon, or shape becomes symmetric. */
  shapeSymmetry: boolean;
  /** Show interior 90° right-angle corner indicators on orthogonal vertices. */
  shapeRightAngles: boolean;
  /** Globally default 15° angle snap on for lines, arrows, and polygons. */
  defaultSnapAngle15: boolean;
  /** Globally default auto-connect for coincident line/arrow endpoints. */
  defaultConnectLines: boolean;

  // --- Virtual Ruler Guidelines ---
  /** Magnetically project pen, highlighter, line, and arrow strokes onto the ruler edges. */
  rulerEdgeSnap: boolean;
  /** Detent-snap ruler rotation to 0°, 15°, 30°, 45°, 60°, 75°, and 90°. */
  rulerAngleSnap: boolean;
}

export const DEFAULT_GUIDES_SETTINGS: GuidesSettings = {
  enabled: true,
  smartPageCenter: true,
  smartObjectEdges: true,
  smartObjectCenters: true,
  smartEqualSpacing: true,
  smartSnapStrength: 'balanced',
  shapeAlignment: true,
  shapeSymmetry: true,
  shapeRightAngles: true,
  defaultSnapAngle15: false,
  defaultConnectLines: false,
  rulerEdgeSnap: true,
  rulerAngleSnap: true,
};

const VALID_STRENGTHS: readonly SmartSnapStrength[] = ['off', 'subtle', 'balanced', 'strong'];

export function normalizeGuidesSettings(raw?: Partial<GuidesSettings> | null): GuidesSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_GUIDES_SETTINGS };
  }
  const strength = VALID_STRENGTHS.includes(raw.smartSnapStrength as SmartSnapStrength)
    ? (raw.smartSnapStrength as SmartSnapStrength)
    : DEFAULT_GUIDES_SETTINGS.smartSnapStrength;

  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_GUIDES_SETTINGS.enabled,
    smartPageCenter:
      typeof raw.smartPageCenter === 'boolean' ? raw.smartPageCenter : DEFAULT_GUIDES_SETTINGS.smartPageCenter,
    smartObjectEdges:
      typeof raw.smartObjectEdges === 'boolean' ? raw.smartObjectEdges : DEFAULT_GUIDES_SETTINGS.smartObjectEdges,
    smartObjectCenters:
      typeof raw.smartObjectCenters === 'boolean' ? raw.smartObjectCenters : DEFAULT_GUIDES_SETTINGS.smartObjectCenters,
    smartEqualSpacing:
      typeof raw.smartEqualSpacing === 'boolean' ? raw.smartEqualSpacing : DEFAULT_GUIDES_SETTINGS.smartEqualSpacing,
    smartSnapStrength: strength,
    shapeAlignment:
      typeof raw.shapeAlignment === 'boolean' ? raw.shapeAlignment : DEFAULT_GUIDES_SETTINGS.shapeAlignment,
    shapeSymmetry:
      typeof raw.shapeSymmetry === 'boolean' ? raw.shapeSymmetry : DEFAULT_GUIDES_SETTINGS.shapeSymmetry,
    shapeRightAngles:
      typeof raw.shapeRightAngles === 'boolean' ? raw.shapeRightAngles : DEFAULT_GUIDES_SETTINGS.shapeRightAngles,
    defaultSnapAngle15:
      typeof raw.defaultSnapAngle15 === 'boolean' ? raw.defaultSnapAngle15 : DEFAULT_GUIDES_SETTINGS.defaultSnapAngle15,
    defaultConnectLines:
      typeof raw.defaultConnectLines === 'boolean' ? raw.defaultConnectLines : DEFAULT_GUIDES_SETTINGS.defaultConnectLines,
    rulerEdgeSnap:
      typeof raw.rulerEdgeSnap === 'boolean' ? raw.rulerEdgeSnap : DEFAULT_GUIDES_SETTINGS.rulerEdgeSnap,
    rulerAngleSnap:
      typeof raw.rulerAngleSnap === 'boolean' ? raw.rulerAngleSnap : DEFAULT_GUIDES_SETTINGS.rulerAngleSnap,
  };
}

/**
 * Returns the screen-space snap threshold in CSS pixels for the configured strength.
 * Visual-only mode ('off') returns a small 3px visual highlight tolerance with `applySnap = false`.
 */
export function resolveSmartSnapConfig(
  strength: SmartSnapStrength
): { thresholdPx: number; applySnap: boolean } {
  switch (strength) {
    case 'off':
      return { thresholdPx: 3, applySnap: false };
    case 'subtle':
      return { thresholdPx: 4, applySnap: true };
    case 'strong':
      return { thresholdPx: 10, applySnap: true };
    case 'balanced':
    default:
      return { thresholdPx: 6, applySnap: true };
  }
}
