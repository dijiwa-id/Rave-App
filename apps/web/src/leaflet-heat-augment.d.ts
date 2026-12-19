import 'leaflet';

declare module 'leaflet' {
  interface HeatLayerOptions {
    minOpacity?: number;
    maxZoom?: number;
    max?: number;
    radius?: number;
    blur?: number;
    gradient?: Record<number, string>;
  }
  interface HeatLayer extends Layer {
    setOptions(o: HeatLayerOptions): this;
    setLatLngs(l: [number, number, number][]): this;
  }
  function heatLayer(latlngs: [number, number, number][], options?: HeatLayerOptions): HeatLayer;
}
