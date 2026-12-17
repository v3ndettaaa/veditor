import type { Annotation } from '../core/types';
import { computePointsBoundingBox } from '../utils/geometry';
import { CLASSIC_STAMPS, STUDY_LABELS, stampTool } from './tools/stamp';

export interface StudyMarker {
  id: string;
  name: string;
  category: string;
  items: Annotation[];
}

// Single editable vector silhouettes. Coordinates are in page points.
const markers: [string, string, string, string, number[][]][] = [
  ['star', 'Star', 'ستاره', '#ed9a14', [[16,0],[21,10],[32,12],[24,20],[26,32],[16,26],[6,32],[8,20],[0,12],[11,10]]],
  ['check', 'Correct', 'درست', '#0c996a', [[0,15],[5,10],[12,17],[28,0],[33,5],[12,28]]],
  ['cross', 'Incorrect', 'نادرست', '#df4656', [[0,5],[5,0],[14,9],[23,0],[28,5],[19,14],[28,23],[23,28],[14,19],[5,28],[0,23],[9,14]]],
  ['arrow', 'Pointer', 'پیکان', '#386bea', [[0,7],[22,7],[22,0],[39,12],[22,24],[22,17],[0,17]]],
  ['flag', 'Bookmark', 'نشانک', '#9560dc', [[0,0],[22,0],[22,34],[11,26],[0,34]]],
  ['tab', 'Page tab', 'زبانه', '#0c998e', [[0,0],[44,0],[36,11],[44,22],[0,22]]],
];

export function studyMarkers(fa: boolean): StudyMarker[] {
  const result = markers.map(([id, en, label, color, coords]): StudyMarker => {
    const points = coords.map(([x, y]) => ({ x, y }));
    return {
      id, name: fa ? label : en, category: fa ? 'نشانه‌ها' : 'Markers',
      items: [{
        id, type: 'polygon', pageIndex: 0, layerId: 'layer-default', createdAt: 0, updatedAt: 0,
        points, box: computePointsBoundingBox(points), opacity: 1, strokeColor: color, fillColor: color,
        fillOpacity: 1, outline: false, strokeStyle: 'solid', strokeWidth: 1, cornerRadius: 1.4,
      }],
    };
  });
  for (const [key, en, label] of STUDY_LABELS) {
    const name = fa ? label : en;
    const item = stampTool.createPresetStamp({ x: 0, y: 0 }, 0, 'layer-default', fa ? key + '_FA' : key);
    item.box = { x: 0, y: 0, width: Math.max(68, 22 + name.length * 7), height: 32 };
    item.rotation = 0;
    item.opacity = 1;
    result.push({ id: key, name, category: fa ? 'مطالعه' : 'Study', items: [item] });
  }
  for (const { key, label } of CLASSIC_STAMPS) {
    const item = stampTool.createPresetStamp({ x: 0, y: 0 }, 0, 'layer-default', key);
    result.push({ id: key, name: label, category: fa ? 'مهرها' : 'Stamps', items: [item] });
  }
  return result;
}
