/**
 * The map boundary.
 *
 * Leaflet owns the inline `transform` of every element it creates: the map pane, each layer pane,
 * each zoom-animated level container, and every tile. Those transforms *are* the layout — a tile
 * with no inline transform sits at the origin of its container, so six correctly-downloaded tiles
 * stack into one square and the map reads as an empty grey box with nothing wrong in the console.
 *
 * That is why the animation layer has to know about it. `touchesMap` answers the question the motion
 * helpers ask before they tween anything: is this element part of a map — as the host, as a
 * descendant the library mounted inside the host, or as an ancestor whose own transform would move
 * the whole map out from under Leaflet's measurements. All three are forbidden; only elements with
 * no relationship to a map may be animated.
 *
 * Kept in its own module with no imports so `npm run check:motion` can exercise the real predicate
 * rather than a copy of it. `.cb-map` is the class this app puts on the host, `.leaflet-container`
 * is the one Leaflet adds to the same element, and `.leaflet-container` alone covers a map that was
 * mounted before the host's own class list settled.
 */

export const MAP_HOST_SELECTOR = ".cb-map, .leaflet-container";

/** True when animating `el` would move, or destroy the layout of, a Leaflet map. */
export function touchesMap(el: Element): boolean {
  // The host itself, and anything the library mounted inside it: panes, levels, tiles, markers. A
  // tile is positioned by nothing but its own inline transform, so an entrance tween that clears
  // one leaves the tile at the origin of its container while the map still believes it is elsewhere.
  if (el.closest(MAP_HOST_SELECTOR) !== null) return true;
  // An ancestor of the host — Leaflet measures this box to place every tile, so an animated
  // transform on it moves the map out from under its own measurements.
  return el.querySelector(MAP_HOST_SELECTOR) !== null;
}
