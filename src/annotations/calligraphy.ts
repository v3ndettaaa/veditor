type XY = { x: number; y: number };
type Path = Pick<CanvasPath, 'moveTo' | 'lineTo' | 'closePath'>;

// Sweep a flat, 35° nib along the filtered centerline. The convex hull of
// two successive stamps is a hexagon. Keep every hull wound the same way
// so crossings are filled once, including on translucent PDF strokes.
export function traceNib(path: Path, points: readonly XY[], width: number, start = 0) {
  const cos = Math.cos((-35 * Math.PI) / 180),
    sin = Math.sin((-35 * Math.PI) / 180);
  for (let i = start; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)],
      b = points[i];
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const u = ((dx * cos + dy * sin < 0 ? -1 : 1) * width) / 2;
    const v = (dy * cos - dx * sin < 0 ? -1 : 1) * width * 0.11;
    const ux = cos * u,
      uy = sin * u,
      vx = -sin * v,
      vy = cos * v;
    path.moveTo(a.x - ux - vx, a.y - uy - vy);
    if (u * v > 0) {
      path.lineTo(a.x + ux - vx, a.y + uy - vy);
      path.lineTo(b.x + ux - vx, b.y + uy - vy);
      path.lineTo(b.x + ux + vx, b.y + uy + vy);
      path.lineTo(b.x - ux + vx, b.y - uy + vy);
      path.lineTo(a.x - ux + vx, a.y - uy + vy);
    } else {
      path.lineTo(a.x - ux + vx, a.y - uy + vy);
      path.lineTo(b.x - ux + vx, b.y - uy + vy);
      path.lineTo(b.x + ux + vx, b.y + uy + vy);
      path.lineTo(b.x + ux - vx, b.y + uy - vy);
      path.lineTo(a.x + ux - vx, a.y + uy - vy);
    }
    path.closePath();
  }
}

export function paintNib(
  ctx: CanvasRenderingContext2D,
  points: readonly XY[],
  width: number,
  color: string,
  start = 0
) {
  ctx.beginPath();
  traceNib(ctx, points, width, start);
  ctx.fillStyle = color;
  ctx.fill();
}
export function pdfNib(points: readonly XY[], width: number, map: (x: number, y: number) => readonly number[]) {
  let ops = '';
  function emit(x: number, y: number, op: string) {
    const [px, py] = map(x, y);
    ops += px.toFixed(3) + ' ' + py.toFixed(3) + ' ' + op + '\n';
  }
  traceNib(
    {
      moveTo: (x, y) => emit(x, y, 'm'),
      lineTo: (x, y) => emit(x, y, 'l'),
      closePath: () => {
        ops += 'h\n';
      },
    },
    points,
    width
  );
  return ops + 'f\n';
}
