import { useCallback, useEffect, useState, type RefObject } from "react";
import { loadManualPanelWidth, saveManualPanelWidth } from "./localGame.js";

export const MIN_PANEL_WIDTH = 260;
export const MAX_AUTO_PANEL_WIDTH = 480;
export const MIN_MAP_WIDTH = 360;
export const DEFAULT_PANEL_WIDTH = 340;
/** Width of the divider plus the two grid gaps around it (see `.game-layout` in app.css). */
export const DIVIDER_TRACK = 10 + 2 * 8;
/** Below this viewport width the layout stacks (app.css media query); no side-by-side fit. */
export const STACKED_MAX_WIDTH = 900;
/** Slack kept under the map when the order controls sit below it, since they change height as
 *  orders are composed. */
export const ACTION_SLACK = 8;
/** What shares the map's column, when it does: each sits in the right column instead in the
 *  landscape layout (see the aspect-ratio media query in app.css). */
const COLUMN_MATES = [".top-bar", ".terrain-picker", ".action-slot > *"];

export interface PanelFitInput {
  /** Height the map's column may use (the layout's height, less any slack). */
  availableHeight: number;
  layoutWidth: number;
  /** Height of the map's column that isn't the map (board border, plus whatever is stacked with
   *  it: top bar, terrain picker, order controls). */
  chromeHeight: number;
  /** Rendered map height / width. */
  mapAspect: number;
}

export interface PanelFit {
  panelWidth: number;
  /** Widest the map may render and still fit the height (never below MIN_MAP_WIDTH). */
  mapWidth: number;
}

/** The side-panel width that lets the map grow as wide as possible without the board column
 *  running past the viewport bottom. The panel is clamped to [MIN, MAX_AUTO]; when a clamp leaves
 *  the map column wider than `mapWidth`, the caller caps and centres the board at `mapWidth`. */
export function autoPanelFit({
  availableHeight,
  layoutWidth,
  chromeHeight,
  mapAspect
}: PanelFitInput): PanelFit {
  const room = layoutWidth - DIVIDER_TRACK;
  const maxPanel = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_AUTO_PANEL_WIDTH, room - MIN_MAP_WIDTH));
  if (!(mapAspect > 0)) {
    return { panelWidth: Math.min(DEFAULT_PANEL_WIDTH, maxPanel), mapWidth: room };
  }
  const fitting = Math.max(0, availableHeight - chromeHeight) / mapAspect;
  const mapWidth = Math.floor(Math.max(MIN_MAP_WIDTH, fitting));
  const panelWidth = Math.round(Math.min(Math.max(room - mapWidth, MIN_PANEL_WIDTH), maxPanel));
  return { panelWidth, mapWidth };
}

interface Box {
  left: number;
  right: number;
  bottom: number;
  width: number;
}

/** Height of the map's column that isn't the map: from the layout's top down to the bottom of the
 *  board or of the lowest `mate` stacked with it (one that overlaps the board horizontally), less
 *  the map itself. Mates beside the board, in the other column, don't count. */
export function columnChromeHeight(
  layoutTop: number,
  mapHeight: number,
  board: Box,
  mates: readonly Box[]
): number {
  const bottom = mates
    .filter((mate) => mate.width > 0 && mate.left < board.right && mate.right > board.left)
    .reduce((low, mate) => Math.max(low, mate.bottom), board.bottom);
  return Math.max(0, bottom - layoutTop - mapHeight);
}

interface MeasuredFit {
  panelWidth: number;
  boardMaxWidth: number | null;
}

/** Side-panel width state: the player's dragged width when set, else an auto-fit width measured
 *  from the rendered map (re-measured when `fitKey` changes, the window resizes, or on reset).
 *  Also reports, in auto mode, the board width that keeps the map inside the layout (whose height
 *  app.css pins to the viewport). */
export function usePanelFit(layoutRef: RefObject<HTMLElement | null>, fitKey: string) {
  const [manualWidth, setManualWidth] = useState<number | null>(() => loadManualPanelWidth());
  const [fit, setFit] = useState<MeasuredFit>({
    panelWidth: DEFAULT_PANEL_WIDTH,
    boardMaxWidth: null
  });
  const [measureTick, setMeasureTick] = useState(0);

  useEffect(() => {
    const onResize = () => setMeasureTick((tick) => tick + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!fitKey) {
      return;
    }
    let frame = 0;
    let attempts = 0;
    const measure = () => {
      if (window.innerWidth <= STACKED_MAX_WIDTH) {
        setFit({ panelWidth: DEFAULT_PANEL_WIDTH, boardMaxWidth: null });
        return;
      }
      const layout = layoutRef.current;
      const board = layout?.querySelector<HTMLElement>(".board");
      const svg = board?.querySelector<SVGSVGElement>(".map-host svg");
      if (!layout || !board || !svg || svg.clientWidth === 0) {
        // The board SVG renders a frame or two after the game loads; keep trying briefly.
        if (attempts++ < 60) {
          frame = window.requestAnimationFrame(measure);
        }
        return;
      }
      const rect = layout.getBoundingClientRect();
      const boardRect = board.getBoundingClientRect();
      const svgRect = svg.getBoundingClientRect();
      const mates = COLUMN_MATES.flatMap((selector) => {
        const mate = layout.querySelector<HTMLElement>(selector);
        return mate ? [mate.getBoundingClientRect()] : [];
      });
      const chromeHeight = columnChromeHeight(rect.top, svgRect.height, boardRect, mates);
      // Only the board's own border left over: the map has the column to itself.
      const mapAlone = chromeHeight <= boardRect.height - svgRect.height;
      const next = autoPanelFit({
        availableHeight: rect.height - (mapAlone ? 0 : ACTION_SLACK),
        layoutWidth: rect.width,
        chromeHeight,
        mapAspect: svgRect.height / svgRect.width
      });
      setFit({
        panelWidth: next.panelWidth,
        boardMaxWidth: next.mapWidth + (boardRect.width - svgRect.width)
      });
    };
    frame = window.requestAnimationFrame(measure);
    return () => window.cancelAnimationFrame(frame);
  }, [layoutRef, fitKey, measureTick]);

  /** A drag: take the width now; it is persisted only when the drag ends (`commit`). */
  const dragTo = useCallback((width: number) => setManualWidth(width), []);
  const commit = useCallback(() => {
    setManualWidth((width) => {
      saveManualPanelWidth(width);
      return width;
    });
  }, []);
  /** Forget the dragged width and re-fit (double-click on the divider). */
  const reset = useCallback(() => {
    saveManualPanelWidth(null);
    setManualWidth(null);
    setMeasureTick((tick) => tick + 1);
  }, []);

  return {
    panelWidth: manualWidth ?? fit.panelWidth,
    // A dragged width is the player's call: let the map fill its column then.
    boardMaxWidth: manualWidth === null ? fit.boardMaxWidth : null,
    dragTo,
    commit,
    reset
  };
}
