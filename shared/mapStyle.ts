/**
 * One map look for every Travony map (apps, tracking page, Tap to Verify):
 * a clean, ride-app style drawn from OpenStreetMap vector tiles by OpenFreeMap (free, no key).
 */
export const MAP_LIBS = {
  css: "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css",
  gl: "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js",
  leaflet: "https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.0.22/leaflet-maplibre-gl.js",
  rtl: "https://unpkg.com/@mapbox/mapbox-gl-rtl-text@0.2.3/mapbox-gl-rtl-text.min.js",
};

export const MAP_ATTRIBUTION = "&copy; OpenStreetMap, OpenFreeMap";

const LIGHT = {
  land: "#f3f4f6", park: "#d5ecd0", water: "#bcdcf4", building: "#e6e8ec", airport: "#e4e6ea",
  road: "#ffffff", edge: "#dde1e6", highway: "#ffe6a3", highwayEdge: "#f0cd74",
  text: "#5f6773", faint: "#8b929c", halo: "#ffffff",
};
const DARK: typeof LIGHT = {
  land: "#1d2127", park: "#1c2d24", water: "#122434", building: "#262b33", airport: "#272c34",
  road: "#3b414b", edge: "#171a1f", highway: "#5a5340", highwayEdge: "#2a2720",
  text: "#b4bac4", faint: "#848b96", halo: "#1d2127",
};

export function mapStyle(dark: boolean): any {
  const c = dark ? DARK : LIGHT;
  const name = ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]];
  const source = "osm";
  const fill = (id: string, layer: string, color: string, extra: object = {}) =>
    ({ id, type: "fill", source, "source-layer": layer, paint: { "fill-color": color }, ...extra });
  const width = (stops: number[]) => ["interpolate", ["exponential", 1.5], ["zoom"], ...stops];
  const road = (id: string, classes: string[], color: string, stops: number[], minzoom: number) => ({
    id, type: "line", source, "source-layer": "transportation", minzoom,
    filter: ["match", ["get", "class"], classes, true, false],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": color, "line-width": width(stops) },
  });
  const label = (id: string, layer: string, size: number, color: string, extra: any = {}) => ({
    id, type: "symbol", source, "source-layer": layer,
    ...extra,
    layout: { "text-field": name, "text-font": ["Noto Sans Regular"], "text-size": size, ...extra.layout },
    paint: { "text-color": color, "text-halo-color": c.halo, "text-halo-width": 1.4 },
  });
  const MAJOR = ["primary", "secondary", "tertiary"];
  const HIGH = ["motorway", "trunk"];

  return {
    version: 8,
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: { [source]: { type: "vector", url: "https://tiles.openfreemap.org/planet" } },
    layers: [
      { id: "land", type: "background", paint: { "background-color": c.land } },
      fill("green", "landcover", c.park, { filter: ["match", ["get", "class"], ["grass", "wood"], true, false] }),
      fill("park", "park", c.park),
      fill("water", "water", c.water),
      { id: "stream", type: "line", source, "source-layer": "waterway", paint: { "line-color": c.water, "line-width": width([10, 1, 18, 6]) } },
      fill("airport", "aeroway", c.airport, { filter: ["==", ["geometry-type"], "Polygon"] }),
      { id: "runway", type: "line", source, "source-layer": "aeroway", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": c.road, "line-width": width([11, 2, 18, 40]) } },
      fill("buildings", "building", c.building, { minzoom: 15 }),
      road("minor-edge", ["minor", "service"], c.edge, [12, 1, 15, 6, 19, 30], 13),
      road("major-edge", MAJOR, c.edge, [9, 1.5, 13, 6, 19, 40], 9),
      road("highway-edge", HIGH, c.highwayEdge, [6, 1.2, 13, 8, 19, 48], 5),
      road("minor", ["minor", "service"], c.road, [12, 0.5, 15, 4, 19, 26], 12),
      road("major", MAJOR, c.road, [9, 0.8, 13, 4, 19, 35], 8),
      road("highway", HIGH, c.highway, [6, 0.6, 13, 5.5, 19, 42], 5),
      {
        id: "border", type: "line", source, "source-layer": "boundary",
        filter: ["all", ["==", ["get", "admin_level"], 2], ["!=", ["get", "maritime"], 1]],
        paint: { "line-color": c.faint, "line-width": 0.8, "line-dasharray": [3, 2] },
      },
      label("road-names", "transportation_name", 11, c.faint, { minzoom: 13, layout: { "symbol-placement": "line" } }),
      label("poi-names", "poi", 11, c.faint, { minzoom: 16, filter: ["<=", ["get", "rank"], 15], layout: { "text-max-width": 8 } }),
      label("water-names", "water_name", 12, c.faint, { filter: ["==", ["geometry-type"], "Point"] }),
      label("area-names", "place", 12, c.text, { minzoom: 11, filter: ["match", ["get", "class"], ["suburb", "neighbourhood", "village", "quarter"], true, false] }),
      label("city-names", "place", 15, c.text, { maxzoom: 14, filter: ["match", ["get", "class"], ["city", "town"], true, false] }),
    ],
  };
}
